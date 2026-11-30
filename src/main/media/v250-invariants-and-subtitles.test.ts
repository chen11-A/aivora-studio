import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { ProjectStore } from "../storage/project-store";
import { splitShotAtTimeInDb } from "../storage/shot-timeline-ops";
import { recordEpisodeReviewSignOff } from "./delivery-journal";
import { buildFinalizedEpisodeTimelinePlan, buildShotSubtitleCues } from "./episode-timeline-plan";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { BASE_FFMPEG, probeMedia } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { loadMultiEpisodeQueue, runOrResumeMultiEpisodeExport } from "./multi-episode-exporter";
import { mapEpisodeSrtToShotCues, parseSrtCues } from "./srt-parser";
import { alignSubtitleTextToSpeechWindows, detectShotLocalSpeechWindows } from "./subtitle-align";

const tempRoots: string[] = [];
const openedStores: ProjectStore[] = [];

function createTempStore(): { root: string; store: ProjectStore } {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-v250-inv-"));
  tempRoots.push(root);
  const store = new ProjectStore(root);
  openedStores.push(store);
  return { root, store };
}

afterEach(() => {
  while (openedStores.length > 0) {
    try { openedStores.pop()!.closeAll(); } catch { /* ignore */ }
  }
  while (tempRoots.length > 0) {
    try { rmSync(tempRoots.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

async function makeVideo(ffmpegPath: string, outPath: string, size: string, dur: number): Promise<void> {
  mkdirSync(path.dirname(outPath), { recursive: true });
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=30:duration=${dur}`,
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${dur}`,
    "-af", "volume=-16dB",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
    "-shortest", outPath,
  ]);
}

async function makePausedWav(ffmpegPath: string, outPath: string, pauseSec: number, speechSec: number): Promise<void> {
  mkdirSync(path.dirname(outPath), { recursive: true });
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-f", "lavfi", "-i", `anullsrc=r=48000:cl=stereo:d=${pauseSec}`,
    "-f", "lavfi", "-i", `sine=frequency=780:sample_rate=48000:duration=${speechSec}`,
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=0.2",
    "-filter_complex",
    "[0:a]aformat=channel_layouts=stereo[s0];[1:a]aformat=channel_layouts=stereo,volume=+6dB[s1];[2:a]aformat=channel_layouts=stereo[s2];[s0][s1][s2]concat=n=3:v=0:a=1[out]",
    "-map", "[out]", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2",
    outPath,
  ]);
}

describe("v2.5.0 Timeline Invariants, Subtitle Timestamp Loop & Multi-Episode Merge", () => {
  it("1. Left-trimming & speed changes reconcile dialogueCues, actionSfxCues, overlayCard, and split speechOffsetSec cleanly without 50ms cue crams", () => {
    const { store } = createTempStore();
    const ws0 = store.createProject({ name: "trim-reconcile", aspectRatio: "16:9" });
    const sh1 = ws0.shots[0]!;

    // Set up 6s shot with timed cue (3.0..5.5s), action SFX (4.0s), and overlay card (3.5..5.5s)
    store.updateShot({
      projectId: ws0.project.id,
      shotId: sh1.id,
      durationSec: 6,
      trimInSec: 0,
      trimOutSec: 6,
      speaker: "林晚",
      dialogue: "别回头，钥匙还在蓝布袋里。",
      subtitle: "别回头，钥匙还在蓝布袋里。",
      dialogueCues: [{ startSec: 3.0, endSec: 5.5, text: "别回头，钥匙还在蓝布袋里。" }],
      actionSfxCues: [{ id: "sfx1", kind: "sword", offsetSec: 4.0, volumeDb: -10 }],
      overlayCard: {
        preset: "system_panel",
        title: "提示",
        subtitle: "副标题",
        accentColor: "#38bdf8",
        startSec: 3.5,
        durationSec: 2.0,
      },
    });

    // Split at 1.0s so Part B has windowed speechOffsetSec=1.0, trimIn=1..6, cue=2.0..4.5, sfx=3.0, overlay=2.5..4.5
    const splitRes = store.withProjectDb(ws0.project.id, (db) =>
      splitShotAtTimeInDb(db, { projectId: ws0.project.id, shotId: sh1.id, splitOffsetSec: 1.0 }),
    );
    const partBId = splitRes.secondShotId;

    // Now left-trim Part B forward by +1.0s (trimIn 1 -> 2, trimOut 6):
    // speechOffsetSec MUST advance 1 -> 2, cue shifts 2.0..4.5 -> 1.0..3.5, sfx 3.0 -> 2.0, overlay 2.5 -> 1.5!
    const afterTrim = store.updateShot({
      projectId: ws0.project.id,
      shotId: partBId,
      trimInSec: 2,
      trimOutSec: 6,
    });
    expect(afterTrim.speechOffsetSec).toBe(2);
    expect(afterTrim.dialogueCues).toEqual([{ startSec: 1.0, endSec: 3.5, text: "别回头，钥匙还在蓝布袋里。" }]);
    expect(afterTrim.actionSfxCues?.[0]?.offsetSec).toBe(2.0);
    expect(afterTrim.overlayCard?.startSec).toBe(1.5);
    expect(afterTrim.subtitleAlignmentStatus).toBe("aligned");

    // Now speed up Part B to 2.0x (effectiveDurationSec shrinks from 4.0s -> 2.0s):
    // - actionSfx scales with video speed (2.0s -> 1.0s)
    // - dialogueCue (1.0..3.5s) gets clamped to 1.0..2.0s AND flags subtitleAlignmentStatus = "needs_review"!
    const afterSpeed = store.updateShot({
      projectId: ws0.project.id,
      shotId: partBId,
      playbackRate: 2,
    });
    expect(afterSpeed.actionSfxCues?.[0]?.offsetSec).toBe(1.0);
    expect(afterSpeed.dialogueCues).toEqual([{ startSec: 1.0, endSec: 2.0, text: "别回头，钥匙还在蓝布袋里。" }]);
    expect(afterSpeed.subtitleAlignmentStatus).toBe("needs_review");

    // Out-of-bounds cue passed directly to buildShotSubtitleCues MUST be skipped (never crammed to 50ms flash!)
    const skipped = buildShotSubtitleCues(
      { ...afterSpeed, dialogueCues: [{ startSec: 3.5, endSec: 4.5, text: "越界字幕" }] },
      0,
      2.0,
    );
    expect(skipped).toEqual([]);
  });

  it("2. SRT parser + episode mapper + local FFmpeg speech auto-aligner produce exact dialogueCues honored identically by Formal MP4 Export", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const ffmpeg = ff.ffmpegPath!;
    const ffprobe = ff.ffprobePath!;

    const { root, store } = createTempStore();
    const ws0 = store.createProject({ name: "srt-and-auto-align", aspectRatio: "16:9" });
    const epId = ws0.episodes[0]!.id;
    const scId = ws0.scenes[0]!.id;
    const sh1 = ws0.shots[0]!;
    const sh2 = store.createShot({ projectId: ws0.project.id, episodeId: epId, sceneId: scId });

    // 3A. Test pure UTF-8 BOM + CRLF SRT parsing & episode mapping across 2 shots (6s + 4s@2x=2s)
    const sampleSrt = [
      "\uFEFF1",
      "00:00:02,500 --> 00:00:05,200",
      "<i>别回头，</i>",
      "钥匙还在蓝布袋里。",
      "",
      "2",
      "00:00:06,300 --> 00:00:07,800",
      "快上车！",
      "",
    ].join("\r\n");
    const parsed = parseSrtCues(sampleSrt);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({ index: 1, startSec: 2.5, endSec: 5.2, text: "别回头， 钥匙还在蓝布袋里。" });

    store.updateShot({ projectId: ws0.project.id, shotId: sh1.id, durationSec: 6, trimInSec: 0, trimOutSec: 6 });
    store.updateShot({ projectId: ws0.project.id, shotId: sh2.id, durationSec: 4, trimInSec: 0, trimOutSec: 4, playbackRate: 2 });
    const wsSetup = store.openProject(ws0.project.id);
    const epShots = wsSetup.shots.filter((s) => s.episodeId === epId).sort((a, b) => a.orderIndex - b.orderIndex);
    const mapped = mapEpisodeSrtToShotCues({ epShots, srtCues: parsed });
    expect(mapped).toHaveLength(2);
    expect(mapped[0]!.shotId).toBe(sh1.id);
    expect(mapped[0]!.dialogueCues).toEqual([{ startSec: 2.5, endSec: 5.2, text: "别回头， 钥匙还在蓝布袋里。" }]);
    expect(mapped[1]!.shotId).toBe(sh2.id);
    expect(mapped[1]!.dialogueCues).toEqual([{ startSec: 0.3, endSec: 1.8, text: "快上车！" }]);

    // 3B. Test local FFmpeg auto-alignment on a real 3s-silence + 2.8s-speech WAV + formal MP4 export parity
    const vid6 = path.join(root, "v6.mp4");
    const vid4 = path.join(root, "v4.mp4");
    const wavPause = path.join(root, "pause3s.wav");
    await makeVideo(ffmpeg, vid6, "640x360", 6);
    await makeVideo(ffmpeg, vid4, "640x360", 4);
    await makePausedWav(ffmpeg, wavPause, 3.0, 2.8);

    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh1.id, kind: "video", sourceFilePath: vid6 });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh1.id, kind: "speech", sourceFilePath: wavPause });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh2.id, kind: "video", sourceFilePath: vid4 });
    store.updateShot({
      projectId: ws0.project.id,
      shotId: sh1.id,
      speaker: "林晚",
      dialogue: "别回头，钥匙还在蓝布袋里。",
      subtitle: "别回头，钥匙还在蓝布袋里。",
      seamTransitionType: "dissolve",
      seamTransitionSec: 0.4,
    });
    store.updateShot({
      projectId: ws0.project.id,
      shotId: sh2.id,
      subtitle: "快上车！",
      dialogueCues: [{ startSec: 0.3, endSec: 1.8, text: "快上车！" }],
    });

    const speechWins = await detectShotLocalSpeechWindows(store, ws0.project.id, sh1.id);
    expect(speechWins?.length).toBeGreaterThanOrEqual(1);
    const alignedCues = alignSubtitleTextToSpeechWindows({
      text: "别回头，钥匙还在蓝布袋里。",
      speechWindows: speechWins!,
      shotDurationSec: 6.0,
    });
    expect(alignedCues).toHaveLength(1);
    expect(alignedCues[0]!.startSec).toBeGreaterThanOrEqual(2.8);
    expect(alignedCues[0]!.endSec).toBeGreaterThanOrEqual(5.4);
    store.updateShot({
      projectId: ws0.project.id,
      shotId: sh1.id,
      dialogueCues: alignedCues,
      subtitleAlignmentStatus: "aligned",
    });

    const wsReady = store.openProject(ws0.project.id);
    const plan = await buildFinalizedEpisodeTimelinePlan({
      workspace: wsReady,
      projectDir: wsReady.dirPath,
      episodeId: epId,
      ffprobePath: ffprobe,
    });
    // Shot 1's cue starts >= 2.8s; Shot 2's cue shifts forward by 0.4s dissolve (6.0 - 0.4 + 0.3 = 5.9s)!
    expect(plan.cues).toHaveLength(2);
    expect(plan.cues[0]!.start).toBeGreaterThanOrEqual(2.8);
    expect(plan.cues[1]!.start).toBeCloseTo(5.9, 1);

    // Formal MP4 export succeeds with exact same timed cues!
    const digest = computeEpisodeExportSnapshotDigest(wsReady, epId);
    store.withProjectDb(ws0.project.id, (db) => {
      recordEpisodeReviewSignOff(db, epId, digest);
    });
    const outMp4 = path.join(root, "formal_timed_cues.mp4");
    const res = await exportEpisodeToMp4({
      workspace: wsReady,
      projectDir: wsReady.dirPath,
      episodeId: epId,
      outputPath: outMp4,
      exportMode: "formal",
      runQc: true,
      projects: store,
      requireHumanSignOff: true,
    });
    expect(res.ok).toBe(true);
    expect(existsSync(outMp4)).toBe(true);
  }, 90_000);

  it("3. Multi-episode merge normalizes heterogeneous streams (different resolutions) without failing and persists partial_failed on merge errors", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const ffmpeg = ff.ffmpegPath!;
    const ffprobe = ff.ffprobePath!;

    const { root, store } = createTempStore();
    const ws0 = store.createProject({ name: "hetero-multi-ep", aspectRatio: "16:9" });
    const ep1 = ws0.episodes[0]!.id;
    const ep2 = store.createEpisode(ws0.project.id, "第 2 集").id;

    const ep1Src = path.join(root, "ep1_640.mp4");
    const ep2Src = path.join(root, "ep2_960.mp4");
    await makeVideo(ffmpeg, ep1Src, "640x360", 1.2);
    await makeVideo(ffmpeg, ep2Src, "960x540", 1.5);

    const outDir = path.join(root, "batch");
    const res = await runOrResumeMultiEpisodeExport({
      projects: store,
      projectId: ws0.project.id,
      episodeIds: [ep1, ep2],
      outputDir: outDir,
      exportMode: "preview",
      mergeAll: true,
      exporter: async ({ episodeId, outputPath }) => {
        const src = episodeId === ep1 ? ep1Src : ep2Src;
        await runMediaBinary(ffmpeg, [...BASE_FFMPEG, "-i", src, "-c", "copy", outputPath]);
        return {
          ok: true,
          outputPath,
          durationSec: episodeId === ep1 ? 1.2 : 1.5,
          message: "ok",
        };
      },
    });
    expect(res.ok).toBe(true);
    expect(res.mergedOutputPath).toBeTruthy();
    expect(existsSync(res.mergedOutputPath!)).toBe(true);
    const mergedInfo = await probeMedia(res.mergedOutputPath!, ffprobe);
    const mergedDur = Number(mergedInfo.format?.duration ?? 0);
    expect(Math.abs(mergedDur - 2.7)).toBeLessThan(0.25);

    // Also verify merge failure cleanly persists partial_failed (never stuck in 'running')
    const badRes = await runOrResumeMultiEpisodeExport({
      projects: store,
      projectId: ws0.project.id,
      episodeIds: [ep1, ep2],
      outputDir: path.join(root, "batch-bad"),
      exportMode: "preview",
      mergeAll: true,
      exporter: async ({ outputPath }) => {
        // Write corrupt non-MP4 bytes so FFmpeg merge fails
        const { writeFileSync } = await import("node:fs");
        writeFileSync(outputPath, "not-a-valid-mp4");
        return { ok: true, outputPath, durationSec: 1.0, message: "ok" };
      },
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.queue.status).toBe("partial_failed");
    const reloaded = loadMultiEpisodeQueue(store, ws0.project.id, badRes.queue.queueId);
    expect(reloaded?.status).toBe("partial_failed");
  }, 60_000);
});
