import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveEffectiveSpeechTake } from "../../shared/media-selection";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { resolveGridAssignPlan, selectSameSceneGridTargets } from "../providers/creative-presets";
import { ProjectStore } from "../storage/project-store";
import {
  reorderEpisodeShotsInDb,
  splitShotAtTimeInDb,
  unsplitShotInDb,
} from "../storage/shot-timeline-ops";
import { recordEpisodeReviewSignOff } from "./delivery-journal";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { preflightEpisodeExport } from "./export-preflight";
import { BASE_FFMPEG, probeMedia, renderShotSegment } from "./export-segment";
import { exportExternalShotPack, scanExternalDropFolder } from "./external-pack";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { exportStandardFinishingPack } from "./finishing-pack";
import { renderShotSeamPreview } from "./seam-preview";

const tempRoots: string[] = [];
const openedStores: ProjectStore[] = [];

function createTempStore(): { root: string; store: ProjectStore } {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-v24-p1-"));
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

async function makeSilentVideo(
  ffmpegPath: string,
  outPath: string,
  durationSec: number,
  color = "0x243b55",
): Promise<void> {
  mkdirSync(path.dirname(outPath), { recursive: true });
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-f", "lavfi", "-i", `testsrc2=size=320x180:rate=30:duration=${durationSec}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-metadata", `comment=${color}`,
    outPath,
  ]);
}

async function makeDualToneSpeechWav(
  ffmpegPath: string,
  outPath: string,
  firstFreqHz: number,
  firstDurSec: number,
  secondFreqHz: number,
  secondDurSec: number,
): Promise<void> {
  mkdirSync(path.dirname(outPath), { recursive: true });
  // FFmpeg `sine` defaults to 0.125 (-18 dBFS); +6 dB yields clean -12 dBFS peak (~-15 dBFS RMS)
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-f", "lavfi", "-i", `sine=frequency=${firstFreqHz}:sample_rate=48000:duration=${firstDurSec}`,
    "-f", "lavfi", "-i", `sine=frequency=${secondFreqHz}:sample_rate=48000:duration=${secondDurSec}`,
    "-filter_complex",
    `[0:a]aformat=channel_layouts=stereo,volume=+6dB[a0];[1:a]aformat=channel_layouts=stereo,volume=+6dB[a1];[a0][a1]concat=n=2:v=0:a=1[out]`,
    "-map", "[out]", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2",
    outPath,
  ]);
}

async function measureBandpassMeanDb(
  ffmpegPath: string,
  mediaPath: string,
  centerHz: number,
  startSec = 0,
  durSec?: number,
): Promise<number> {
  const args = ["-hide_banner", "-nostdin"];
  if (startSec > 0) args.push("-ss", startSec.toFixed(3));
  if (durSec && durSec > 0) args.push("-t", durSec.toFixed(3));
  args.push(
    "-i", mediaPath,
    "-af", `bandpass=f=${centerHz}:width_type=h:w=120,volumedetect`,
    "-f", "null", "-",
  );
  const { stderr } = await runMediaBinary(ffmpegPath, args);
  const m = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
  return m ? Number(m[1]) : -120;
}

describe("v2.4 P1 Audit Regressions", () => {
  it("P1-1: lossless 6s split at 2s preserves continuous speech/dialogue/subtitle, keeps outgoing seam only on Part B, and restores atomically via unsplit", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const ffmpeg = ff.ffmpegPath!;
    const ffprobe = ff.ffprobePath!;

    const { root, store } = createTempStore();
    const ws0 = store.createProject({ name: "p1-split-test", aspectRatio: "16:9" });
    const epId = ws0.episodes[0]!.id;
    const scId = ws0.scenes[0]!.id;
    const sh1 = ws0.shots[0]!;
    store.createShot({ projectId: ws0.project.id, episodeId: epId, sceneId: scId });

    const vidPath = path.join(root, "shot6s.mp4");
    const wavPath = path.join(root, "speech6s_dualtone.wav");
    await makeSilentVideo(ffmpeg, vidPath, 6.0);
    // 0-2s = 350 Hz (first half), 2-6s = 1400 Hz (second half)
    await makeDualToneSpeechWav(ffmpeg, wavPath, 350, 2.0, 1400, 4.0);

    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh1.id, kind: "video", sourceFilePath: vidPath });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh1.id, kind: "speech", sourceFilePath: wavPath });
    store.updateShot({
      projectId: ws0.project.id,
      shotId: sh1.id,
      title: "书店对峙",
      durationSec: 6,
      trimInSec: 0,
      trimOutSec: 6,
      speaker: "林晚",
      dialogue: "前半句不要慌，后半句立刻反击。",
      subtitle: "前半句不要慌，后半句立刻反击。",
      seamTransitionType: "dissolve",
      seamTransitionSec: 0.6,
      audioJcutSec: 0.3,
      seamSfxType: "whoosh",
      seamSfxVolumeDb: -8,
      impactFx: "impact_flash",
      actionSfxCues: [
        { id: "c1", kind: "footstep", offsetSec: 0.5, volumeDb: -10 },
        { id: "c2", kind: "sword", offsetSec: 4.2, volumeDb: -8 },
      ],
    });
    // Simulate a real TTS-generated prompt_snapshot so we prove split keeps BOTH halves non-stale!
    const wsPreSplit = store.openProject(ws0.project.id);
    const origSpeechId = wsPreSplit.shots.find((s) => s.id === sh1.id)!.selectedSpeechTakeId!;
    store.withProjectDb(ws0.project.id, (db) => {
      db.run(
        `UPDATE takes SET prompt_snapshot = ? WHERE id = ?`,
        "[voice:alloy] 前半句不要慌，后半句立刻反击。",
        origSpeechId,
      );
    });

    // Split 6s shot at 2.0s
    const splitRes = store.withProjectDb(ws0.project.id, (db) =>
      splitShotAtTimeInDb(db, { projectId: ws0.project.id, shotId: sh1.id, splitOffsetSec: 2.0 }),
    );
    const wsSplit = store.openProject(ws0.project.id);
    const epShots = wsSplit.shots
      .filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(epShots).toHaveLength(3);

    const partA = epShots[0]!;
    const partB = epShots[1]!;
    expect(partA.id).toBe(splitRes.firstShotId);
    expect(partB.id).toBe(splitRes.secondShotId);

    // Part A assertions: 0..2s video & speech, first half dialogue/subtitle, entry impactFx kept, internal seam reset
    expect(partA.trimInSec).toBe(0);
    expect(partA.trimOutSec).toBe(2);
    expect(partA.speechOffsetSec).toBe(0);
    expect(partA.speechTrimEndSec).toBe(2);
    expect(partA.dialogue.length).toBeGreaterThan(0);
    expect(partA.subtitle.length).toBeGreaterThan(0);
    expect(partA.selectedSpeechTakeId).toBeTruthy();
    expect(partA.impactFx).toBe("impact_flash");
    expect(partA.seamTransitionType).toBe("cut");
    expect(partA.audioJcutSec).toBe(0);
    expect(partA.seamSfxType).toBe("none");
    expect(partA.actionSfxCues?.map((c) => c.offsetSec)).toEqual([0.5]);

    // Part B assertions: 2..6s video & speech, second half dialogue/subtitle, NO duplicate entry flash, inherits speech & outgoing seam!
    expect(partB.trimInSec).toBe(2);
    expect(partB.trimOutSec).toBe(6);
    expect(partB.speechOffsetSec).toBe(2);
    expect(partB.speechTrimEndSec).toBeNull();
    expect(partB.dialogue.length).toBeGreaterThan(0);
    expect(partB.subtitle.length).toBeGreaterThan(0);
    expect(`${partA.dialogue}${partB.dialogue}`).toBe("前半句不要慌，后半句立刻反击。");
    expect(`${partA.subtitle}${partB.subtitle}`).toBe("前半句不要慌，后半句立刻反击。");
    expect(partB.speakerStatus).toBe("confirmed");
    expect(partB.selectedSpeechTakeId).toBeTruthy();
    expect(partB.impactFx).toBe("none");
    expect(partB.seamTransitionType).toBe("dissolve");
    expect(partB.seamTransitionSec).toBe(0.6);
    expect(partB.audioJcutSec).toBe(0.3);
    expect(partB.seamSfxType).toBe("whoosh");
    expect(partB.actionSfxCues?.map((c) => c.offsetSec)).toEqual([2.2]);

    // Real FFmpeg segment render proof: Part A has 350 Hz (2s), Part B has 1400 Hz (4s), AND both stay TTS-ready!
    const effA = resolveEffectiveSpeechTake(partA, wsSplit.takes, wsSplit.assets);
    const effB = resolveEffectiveSpeechTake(partB, wsSplit.takes, wsSplit.assets);
    expect(effA.status.state).toBe("ready");
    expect(effB.status.state).toBe("ready");
    expect(effA.take).toBeTruthy();
    expect(effB.take).toBeTruthy();

    const segDir = path.join(root, "split-segs");
    mkdirSync(segDir, { recursive: true });
    const takeA = wsSplit.takes.find((t) => t.id === partA.selectedVideoTakeId)!;
    const speechA = effA.take!;
    const takeB = wsSplit.takes.find((t) => t.id === partB.selectedVideoTakeId)!;
    const speechB = effB.take!;

    const segAName = await renderShotSegment({
      dir: segDir, index: 0, shot: partA, take: takeA, speechTake: speechA,
      projectDir: wsSplit.dirPath, aspectRatio: "16:9", ffmpegPath: ffmpeg, ffprobePath: ffprobe,
    });
    const segBName = await renderShotSegment({
      dir: segDir, index: 1, shot: partB, take: takeB, speechTake: speechB,
      projectDir: wsSplit.dirPath, aspectRatio: "16:9", ffmpegPath: ffmpeg, ffprobePath: ffprobe,
    });
    const segAPath = path.join(segDir, segAName);
    const segBPath = path.join(segDir, segBName);
    const infoA = await probeMedia(segAPath, ffprobe);
    const infoB = await probeMedia(segBPath, ffprobe);
    expect(Math.abs(Number(infoA.format?.duration ?? 0) - 2.0)).toBeLessThan(0.2);
    expect(Math.abs(Number(infoB.format?.duration ?? 0) - 4.0)).toBeLessThan(0.2);

    const a350 = await measureBandpassMeanDb(ffmpeg, segAPath, 350, 0.2, 1.5);
    const a1400 = await measureBandpassMeanDb(ffmpeg, segAPath, 1400, 0.2, 1.5);
    const b350 = await measureBandpassMeanDb(ffmpeg, segBPath, 350, 0.2, 3.0);
    const b1400 = await measureBandpassMeanDb(ffmpeg, segBPath, 1400, 0.2, 3.0);
    expect(a350).toBeGreaterThan(-25);
    expect(a350 - a1400).toBeGreaterThan(20);
    expect(b1400).toBeGreaterThan(-25);
    expect(b1400 - b350).toBeGreaterThan(20);

    // Preflight on split shots must NOT falsely flag sliced 6s speech as exceeding 2s/4s halves!
    const pfSplit = await preflightEpisodeExport({
      workspace: wsSplit,
      episodeId: epId,
      projectDir: wsSplit.dirPath,
    });
    expect(pfSplit.warnings.some((w) => w.includes("对白配音实测") || w.includes("视频画面短于"))).toBe(false);

    // Atomic unsplit restores exact original shot (Ctrl+Z)
    store.withProjectDb(ws0.project.id, (db) =>
      unsplitShotInDb(db, {
        projectId: ws0.project.id,
        firstShotId: splitRes.firstShotId,
        secondShotId: splitRes.secondShotId,
        snapshot: splitRes.snapshot,
      }),
    );
    const wsRestored = store.openProject(ws0.project.id);
    const shotsAfterUndo = wsRestored.shots
      .filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(shotsAfterUndo).toHaveLength(2);
    const restored = shotsAfterUndo[0]!;
    expect(restored.title).toBe("书店对峙");
    expect(restored.durationSec).toBe(6);
    expect(restored.trimInSec).toBe(0);
    expect(restored.trimOutSec).toBe(6);
    expect(restored.speechOffsetSec).toBe(0);
    expect(restored.speechTrimEndSec).toBeNull();
    expect(restored.dialogue).toBe("前半句不要慌，后半句立刻反击。");
    expect(restored.subtitle).toBe("前半句不要慌，后半句立刻反击。");
    expect(restored.seamTransitionType).toBe("dissolve");
    expect(restored.audioJcutSec).toBe(0.3);
    expect(restored.seamSfxType).toBe("whoosh");
    expect(restored.actionSfxCues).toHaveLength(2);
  }, 60_000);

  it("P1-2: Finishing Pack shares finalized dissolve timeline with Formal MP4, conforms speed/freeze/grade clips, and emits Apple FCPXML 1.10 <media-rep> + real transitions", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const ffmpeg = ff.ffmpegPath!;
    const ffprobe = ff.ffprobePath!;

    const { root, store } = createTempStore();
    const ws0 = store.createProject({ name: "p1-finishing-parity", aspectRatio: "16:9" });
    const epId = ws0.episodes[0]!.id;
    const scId = ws0.scenes[0]!.id;
    const sh1 = ws0.shots[0]!;
    const sh2 = store.createShot({ projectId: ws0.project.id, episodeId: epId, sceneId: scId });

    const v1 = path.join(root, "s1.mp4");
    const v2 = path.join(root, "s2.mp4");
    const sp1 = path.join(root, "sp1.wav");
    const sp2 = path.join(root, "sp2.wav");
    await makeSilentVideo(ffmpeg, v1, 2.0);
    await makeSilentVideo(ffmpeg, v2, 3.0);
    await makeDualToneSpeechWav(ffmpeg, sp1, 440, 1.5, 440, 1.5);
    await makeDualToneSpeechWav(ffmpeg, sp2, 1200, 1.2, 1200, 1.2);

    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh1.id, kind: "video", sourceFilePath: v1 });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh1.id, kind: "speech", sourceFilePath: sp1 });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh2.id, kind: "video", sourceFilePath: v2 });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh2.id, kind: "speech", sourceFilePath: sp2 });

    // Shot 1: 2s @ 0.5x (= 4.0s) + 1.0s freeze = 5.0s, dissolve 0.6s into Shot 2 (3.0s) -> total = 7.4s!
    store.updateShot({
      projectId: ws0.project.id,
      shotId: sh1.id,
      durationSec: 2,
      trimInSec: 0,
      trimOutSec: 2,
      playbackRate: 0.5,
      freezeTailSec: 1.0,
      colorGradePreset: "bw_flashback",
      seamTransitionType: "dissolve",
      seamTransitionSec: 0.6,
      speaker: "林晚",
      dialogue: "慢镜定格叠化测试。",
      subtitle: "慢镜定格叠化测试。",
    });
    store.updateShot({
      projectId: ws0.project.id,
      shotId: sh2.id,
      durationSec: 3,
      trimInSec: 0,
      trimOutSec: 3,
      speaker: "林晚",
      dialogue: "叠化后第二镜提前对齐。",
      subtitle: "叠化后第二镜提前对齐。",
    });

    const ws = store.openProject(ws0.project.id);
    const digest = computeEpisodeExportSnapshotDigest(ws, epId);
    store.withProjectDb(ws0.project.id, (db) => recordEpisodeReviewSignOff(db, epId, digest));

    const outMp4 = path.join(root, "formal.mp4");
    const exported = await exportEpisodeToMp4({
      workspace: store.openProject(ws0.project.id),
      projectDir: ws.dirPath,
      episodeId: epId,
      outputPath: outMp4,
      exportMode: "formal",
      projects: store,
      runQc: true,
    });
    expect(exported.ok, exported.message).toBe(true);
    const mp4Info = await probeMedia(outMp4, ffprobe);
    const mp4Dur = Number(mp4Info.format?.duration ?? 0);
    expect(Math.abs(mp4Dur - 7.4)).toBeLessThan(0.25);

    const packDir = path.join(root, "finishing-pack");
    const pack = await exportStandardFinishingPack({
      workspace: store.openProject(ws0.project.id),
      projectDir: ws.dirPath,
      episodeId: epId,
      targetDir: packDir,
      fps: "30/1",
    });
    expect(pack.ok).toBe(true);

    // 1. Finishing Pack total duration & dialogue stem duration match Formal MP4 (7.4s, NOT 8.0s!)
    const tJson = JSON.parse(readFileSync(pack.timelineJsonPath, "utf8")) as {
      totalDurationSec: number;
      totalTransitionReductionSec: number;
      conformedMedia: boolean;
      events: Array<{ recordInSec: number; recordOutSec: number; durationSec: number }>;
    };
    expect(tJson.conformedMedia).toBe(true);
    expect(tJson.totalTransitionReductionSec).toBeCloseTo(0.6, 2);
    expect(tJson.totalDurationSec).toBeCloseTo(7.4, 2);
    expect(Math.abs(tJson.totalDurationSec - mp4Dur)).toBeLessThan(0.25);
    expect(tJson.events[1]!.recordInSec).toBeCloseTo(4.4, 2);

    const dlgInfo = await probeMedia(pack.stemFiles.dialogue, ffprobe);
    expect(Math.abs(Number(dlgInfo.format?.duration ?? 0) - 7.4)).toBeLessThan(0.2);
    // Shot 2's 1200 Hz dialogue MUST start at ~4.4s (shifted forward by 0.6s dissolve, NOT at 5.0s!)
    const dlg1200At45 = await measureBandpassMeanDb(ffmpeg, pack.stemFiles.dialogue, 1200, 4.45, 0.45);
    expect(dlg1200At45).toBeGreaterThan(-26);

    // 2. SRT subtitle for Shot 2 starts at 00:00:04,400 (transition-realigned!)
    const srtText = readFileSync(pack.srtPath, "utf8");
    expect(srtText).toContain("00:00:04,400 -->");

    // 3. Conformed media/SHOT_001.mp4 reflects 0.5x speed + 1.0s freeze (= 5.0s, NOT raw 2.0s!)
    const shot1MediaInfo = await probeMedia(path.join(packDir, "media/SHOT_001.mp4"), ffprobe);
    expect(Math.abs(Number(shot1MediaInfo.format?.duration ?? 0) - 5.0)).toBeLessThan(0.2);

    // 4. Apple FCPXML 1.10 strict <media-rep> compliance + real <transition> + exact 222 frames (7.4s @ 30fps)
    const fcpxml = readFileSync(pack.fcpxmlPath, "utf8");
    expect(fcpxml).toContain('<fcpxml version="1.10">');
    expect(fcpxml).not.toMatch(/<asset\b[^>]*\bsrc=/);
    expect(fcpxml).toContain('<media-rep kind="original-media" src="file://');
    expect(fcpxml).toContain('<transition name="Cross Dissolve"');
    expect(fcpxml).toContain('duration="22200/3000s"');

    // 5. OTIO has real Transition.1 (SMPTE_Dissolve) and exact 222-frame track parity
    const otio = JSON.parse(readFileSync(pack.otioPath, "utf8")) as {
      tracks: {
        children: Array<{
          name: string;
          children: Array<{
            OTIO_SCHEMA: string;
            transition_type?: string;
            source_range?: { duration: { value: number } };
          }>;
        }>;
      };
    };
    const vTrack = otio.tracks.children[0]!;
    expect(vTrack.children.map((c) => c.OTIO_SCHEMA)).toEqual(["Clip.2", "Transition.1", "Clip.2"]);
    expect(vTrack.children[1]!.transition_type).toBe("SMPTE_Dissolve");
    const vSumFrames = vTrack.children
      .filter((c) => c.OTIO_SCHEMA === "Clip.2")
      .reduce((acc, c) => acc + (c.source_range?.duration.value ?? 0), 0);
    const a1Frames = otio.tracks.children[1]!.children[0]!.source_range!.duration.value;
    expect(vSumFrames).toBe(222);
    expect(a1Frames).toBe(222);

    // 6. All CHECKSUMS.sha256 match disk bytes
    const sumLines = readFileSync(pack.checksumsPath, "utf8").trim().split("\n");
    for (const line of sumLines) {
      const [hash, rel] = line.split("  ");
      const actual = createHash("sha256").update(readFileSync(path.join(packDir, rel!))).digest("hex");
      expect(actual).toBe(hash);
    }
  }, 120_000);

  it("P1-3: grid locks same-scene shot IDs immune to reordering; Flow pack exports only paid_video shots while preserving original numbers", () => {
    const { root, store } = createTempStore();
    const ws0 = store.createProject({ name: "p1-grid-flow-test", aspectRatio: "16:9" });
    const epId = ws0.episodes[0]!.id;
    const bookstoreSceneId = ws0.scenes[0]!.id;
    const teahouseSceneId = "sc_teahouse_02";
    store.withProjectDb(ws0.project.id, (db) => {
      db.run(`UPDATE scenes SET title = '旧书店' WHERE id = ?`, bookstoreSceneId);
      db.run(
        `INSERT INTO scenes (id, episode_id, order_index, title, summary, paragraph_start, paragraph_end)
         VALUES (?, ?, 1, '茶楼', '茶楼会面', 2, 4)`,
        teahouseSceneId,
        epId,
      );
    });

    const sh1 = ws0.shots[0]!;
    const sh2 = store.createShot({ projectId: ws0.project.id, episodeId: epId, sceneId: bookstoreSceneId });
    const sh3 = store.createShot({ projectId: ws0.project.id, episodeId: epId, sceneId: teahouseSceneId });
    const sh4 = store.createShot({ projectId: ws0.project.id, episodeId: epId, sceneId: teahouseSceneId });
    store.updateShot({ projectId: ws0.project.id, shotId: sh1.id, title: "书店门铃", videoPlanMode: "paid_video" });
    store.updateShot({ projectId: ws0.project.id, shotId: sh2.id, title: "书架静帧", videoPlanMode: "still_motion" });
    store.updateShot({ projectId: ws0.project.id, shotId: sh3.id, title: "茶楼推门", videoPlanMode: "paid_video" });
    store.updateShot({ projectId: ws0.project.id, shotId: sh4.id, title: "茶楼空镜跳过", videoPlanMode: "skip" });

    // 1. Grid prompt from Shot 1 MUST lock ONLY same-scene Bookstore shots [sh1, sh2] (never Teahouse sh3/sh4!)
    const wsBefore = store.openProject(ws0.project.id);
    const epShotsBefore = wsBefore.shots
      .filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const gridPlan = selectSameSceneGridTargets({
      epShots: epShotsBefore,
      startShotId: sh1.id,
      layout: "2x2",
      mode: "multi_shot",
    });
    expect(gridPlan.targetShotIds).toEqual([sh1.id, sh2.id]);
    expect(gridPlan.targetLabels[0]).toContain("镜 01");
    expect(gridPlan.targetLabels[1]).toContain("镜 02");

    // Drag-reorder shots BEFORE backfilling grid -> locked targetShotIds MUST still target [sh1, sh2]!
    store.withProjectDb(ws0.project.id, (db) =>
      reorderEpisodeShotsInDb(db, {
        projectId: ws0.project.id,
        episodeId: epId,
        orderedShotIds: [sh4.id, sh3.id, sh2.id, sh1.id],
      }),
    );
    const wsReordered = store.openProject(ws0.project.id);
    const assignPlan = resolveGridAssignPlan({
      epShots: wsReordered.shots.filter((s) => s.episodeId === epId),
      startShotId: sh1.id,
      layout: "2x2",
      mode: "multi_shot",
      cellCount: 4,
      lockedTargetShotIds: gridPlan.targetShotIds,
    });
    expect(assignPlan.assignments.map((a) => ({ cell: a.cellIndex, shotId: a.shot.id }))).toEqual([
      { cell: 0, shotId: sh1.id },
      { cell: 1, shotId: sh2.id },
    ]);

    // Restore original order for Flow external pack test
    store.withProjectDb(ws0.project.id, (db) =>
      reorderEpisodeShotsInDb(db, {
        projectId: ws0.project.id,
        episodeId: epId,
        orderedShotIds: [sh1.id, sh2.id, sh3.id, sh4.id],
      }),
    );
    const wsFlow = store.openProject(ws0.project.id);
    const outDir = path.join(root, "flow-pack-out");
    const flowPack = exportExternalShotPack({
      workspace: wsFlow,
      projectDir: wsFlow.dirPath,
      episodeId: epId,
      targetDir: outDir,
    });
    expect(flowPack.ok).toBe(true);
    expect(flowPack.exportedShotsCount).toBe(2);
    expect(flowPack.excludedStillCount).toBe(1);
    expect(flowPack.excludedSkipCount).toBe(1);

    const md = readFileSync(path.join(flowPack.outputDir!, "提示词总表.md"), "utf8");
    expect(md).toContain("## 镜 01 · 书店门铃");
    expect(md).toContain("## 镜 03 · 茶楼推门");
    expect(md).toContain("`03.mp4`");
    expect(md).not.toContain("## 镜 02");
    expect(md).not.toContain("## 镜 04");
    expect(md).not.toContain("`02.mp4`");
    expect(md).not.toContain("`04.mp4`");

    // Verify drop-folder provenance matching maps 03_flow.mp4 -> original Shot 3 and flags 02_still.mp4 for manual review!
    const dropDir = path.join(flowPack.outputDir!, "回流放入这里");
    writeFileSync(path.join(dropDir, "03_flow.mp4"), Buffer.from("fake-mp4-shot3"));
    writeFileSync(path.join(dropDir, "02_still.mp4"), Buffer.from("fake-mp4-shot2"));
    const scan = scanExternalDropFolder({ workspace: wsFlow, episodeId: epId, folderDir: dropDir });
    const item3 = scan.items.find((i) => i.fileName === "03_flow.mp4")!;
    const item2 = scan.items.find((i) => i.fileName === "02_still.mp4")!;
    expect(item3.provenanceStatus).toBe("matched");
    expect(item3.matchedShotId).toBe(sh3.id);
    expect(item2.provenanceStatus).toBe("manual_review");
    expect(item2.matchedShotId).toBeNull();
  });

  it("P1-4: seam preview seeks standalone speech to the exact tail of Shot A (1400 Hz @ 4-6s, NOT 350 Hz @ 0-2s)", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath).toBeTruthy();
    const ffmpeg = ff.ffmpegPath!;

    const { root, store } = createTempStore();
    const ws0 = store.createProject({ name: "p1-seam-audio-seek", aspectRatio: "16:9" });
    const epId = ws0.episodes[0]!.id;
    const scId = ws0.scenes[0]!.id;
    const shA = ws0.shots[0]!;
    const shB = store.createShot({ projectId: ws0.project.id, episodeId: epId, sceneId: scId });

    const vidA = path.join(root, "vidA_6s.mp4");
    const vidB = path.join(root, "vidB_3s.mp4");
    const speechA = path.join(root, "speechA_dualtone_6s.wav");
    await makeSilentVideo(ffmpeg, vidA, 6.0);
    await makeSilentVideo(ffmpeg, vidB, 3.0);
    // 0-3s = 350 Hz (head line), 3-6s = 1400 Hz (tail line)
    await makeDualToneSpeechWav(ffmpeg, speechA, 350, 3.0, 1400, 3.0);

    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: shA.id, kind: "video", sourceFilePath: vidA });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: shA.id, kind: "speech", sourceFilePath: speechA });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: shB.id, kind: "video", sourceFilePath: vidB });
    store.updateShot({
      projectId: ws0.project.id,
      shotId: shA.id,
      durationSec: 6,
      trimInSec: 0,
      trimOutSec: 6,
      speaker: "林晚",
      dialogue: "前两秒是一句，后两秒是另一句。",
      subtitle: "前两秒是一句，后两秒是另一句。",
      seamTransitionType: "cut",
    });
    store.updateShot({ projectId: ws0.project.id, shotId: shB.id, durationSec: 3, trimInSec: 0, trimOutSec: 3 });

    const ws = store.openProject(ws0.project.id);
    const preview = await renderShotSeamPreview({
      workspace: ws,
      projectDir: ws.dirPath,
      episodeId: epId,
      shotId: shA.id,
    });
    expect(preview.ok, preview.message).toBe(true);
    expect(preview.mediaPath).toBeTruthy();

    const previewAbs = path.join(ws.dirPath, preview.mediaPath!);
    expect(existsSync(previewAbs)).toBe(true);

    // Inspect first 1.6s of the seam preview (= Shot A's 4.0-5.6s tail): MUST be 1400 Hz, NOT 350 Hz!
    const tail350Db = await measureBandpassMeanDb(ffmpeg, previewAbs, 350, 0.15, 1.5);
    const tail1400Db = await measureBandpassMeanDb(ffmpeg, previewAbs, 1400, 0.15, 1.5);
    expect(tail1400Db).toBeGreaterThan(-26);
    expect(tail1400Db - tail350Db).toBeGreaterThan(20);
  }, 60_000);
});
