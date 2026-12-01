import { cpSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { ProjectStore } from "../storage/project-store";
import { recordEpisodeReviewSignOff } from "./delivery-journal";
import { importEpisodeSrtText } from "./episode-srt-import";
import { buildFinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { getEpisodePreviewTimeline } from "./preview-timeline";
import { previewSegmentPosition } from "../../shared/preview-timeline";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { BASE_FFMPEG } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { exportStandardFinishingPack } from "./finishing-pack";
import { parseSrtCues, prepareEpisodeSrtTrack } from "./srt-parser";

const tempRoots: string[] = [];
const openedStores: ProjectStore[] = [];

afterEach(() => {
  while (openedStores.length > 0) {
    try { openedStores.pop()!.closeAll(); } catch { /* ignore */ }
  }
  while (tempRoots.length > 0) {
    try { rmSync(tempRoots.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

async function makeSlateVideo(ffmpegPath: string, outPath: string, colorHex: string, durSec: number): Promise<void> {
  mkdirSync(path.dirname(outPath), { recursive: true });
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-f", "lavfi", "-i", `color=c=${colorHex}:s=640x360:r=30:d=${durSec}`,
    "-f", "lavfi", "-i", `sine=frequency=220:sample_rate=48000:duration=${durSec}`,
    "-af", "volume=-24dB",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
    "-shortest", outPath,
  ]);
}

async function makeSpeechWav(ffmpegPath: string, outPath: string, durSec: number): Promise<void> {
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-f", "lavfi", "-i", `sine=frequency=880:sample_rate=48000:duration=${durSec}`,
    "-af", "volume=-12dB", "-c:a", "pcm_s16le", outPath,
  ]);
}

async function bottomBandMaxY(ffmpegPath: string, imgPath: string): Promise<number> {
  const { stdout, stderr } = await runMediaBinary(ffmpegPath, [
    "-hide_banner", "-nostdin", "-i", imgPath,
    "-vf", "crop=iw*0.8:ih*0.2:iw*0.1:ih*0.78,signalstats,metadata=print:file=-",
    "-f", "null", "-",
  ]);
  const m = `${stdout}\n${stderr}`.match(/lavfi\.signalstats\.YMAX=(\d+)/);
  return m ? Number(m[1]) : 0;
}

const SPEECH_EXTENDED_SRT = [
  "1",
  "00:00:08,500 --> 00:00:10,800",
  "钥匙在蓝布袋里。",
  "",
  "2",
  "00:00:11,000 --> 00:00:12,000",
  "快走！",
  "",
].join("\n");

describe("v2.5.2 SRT import shares the finalized (speech-extended) export timeline", () => {
  it("keeps cues past the nominal 10s when real speech extends the episode to 12.12s, and round-trips through Finishing Pack + Formal MP4", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const ffmpeg = ff.ffmpegPath!;
    const ffprobe = ff.ffprobePath!;

    const root = mkdtempSync(path.join(tmpdir(), "aivora-v252-srt-"));
    tempRoots.push(root);
    const store = new ProjectStore(root);
    openedStores.push(store);
    const ws0 = store.createProject({ name: "speech-extended-srt", aspectRatio: "16:9" });
    const pid = ws0.project.id;
    const epId = ws0.episodes[0]!.id;
    const sh1 = ws0.shots[0]!;
    const sh2 = store.createShot({ projectId: pid, episodeId: epId, sceneId: ws0.scenes[0]!.id });

    const vid1 = path.join(root, "shot1_5s.mp4");
    const vid2 = path.join(root, "shot2_5s.mp4");
    const speech2 = path.join(root, "shot2_speech_7s.wav");
    await makeSlateVideo(ffmpeg, vid1, "0x16202e", 5);
    await makeSlateVideo(ffmpeg, vid2, "0x1d192e", 5);
    await makeSpeechWav(ffmpeg, speech2, 7);

    store.updateShot({ projectId: pid, shotId: sh1.id, durationSec: 5, trimInSec: 0, trimOutSec: 5, subtitle: "" });
    // Dialogue/speaker BEFORE speech import so the take is not flagged stale.
    store.updateShot({
      projectId: pid, shotId: sh2.id, durationSec: 5, trimInSec: 0, trimOutSec: 5,
      speaker: "林晚", dialogue: "钥匙在蓝布袋里。快走！", subtitle: "",
    });
    store.importShotTakeFromPath({ projectId: pid, shotId: sh1.id, kind: "video", sourceFilePath: vid1 });
    store.importShotTakeFromPath({ projectId: pid, shotId: sh2.id, kind: "video", sourceFilePath: vid2 });
    store.importShotTakeFromPath({ projectId: pid, shotId: sh2.id, kind: "speech", sourceFilePath: speech2 });

    const wsBefore = store.openProject(pid);
    const planBefore = await buildFinalizedEpisodeTimelinePlan({
      workspace: wsBefore, projectDir: wsBefore.dirPath, episodeId: epId, ffprobePath: ffprobe,
    });
    expect(planBefore.totalDurationSec).toBeCloseTo(12.12, 2);

    // Documents the v2.5.1 defect: the nominal 10s timeline clips cue 1 and drops cue 2.
    const epShots = wsBefore.shots.filter((s) => s.episodeId === epId).sort((a, b) => a.orderIndex - b.orderIndex);
    const nominal = prepareEpisodeSrtTrack({ epShots, srtCues: parseSrtCues(SPEECH_EXTENDED_SRT) });
    expect(nominal.clippedCount).toBe(1);
    expect(nominal.droppedCount).toBe(1);

    // Exact production import path (same function the IPC handler calls).
    const imported = await importEpisodeSrtText({
      projects: store, projectId: pid, episodeId: epId, rawText: SPEECH_EXTENDED_SRT, ffprobePath: ffprobe,
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.episodeDurationSec).toBeCloseTo(12.12, 2);
    expect(imported.clippedCount).toBe(0);
    expect(imported.droppedCount).toBe(0);
    expect(imported.message).toContain("完整保留原始时间戳");
    expect(imported.message).not.toContain("截断");
    expect(imported.cues.map((c) => [c.startSec, c.endSec])).toEqual([[8.5, 10.8], [11, 12]]);

    const wsAfter = store.openProject(pid);
    expect(wsAfter.episodes[0]!.subtitleCues!.map((c) => [c.startSec, c.endSec])).toEqual([[8.5, 10.8], [11, 12]]);

    const preview = await getEpisodePreviewTimeline({ workspace: wsAfter, episodeId: epId, ffprobePath: ffprobe });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.timeline.totalDurationSec).toBeCloseTo(12.12, 2);
    expect(preview.timeline.windows.map((w) => [w.startSec, w.endSec])).toEqual([[0, 5], [5, 12.12]]);
    expect(preview.timeline.cues.find((c) => 11.5 >= c.startSec && 11.5 < c.endSec)?.text).toBe("快走！");
    expect(previewSegmentPosition(preview.timeline.windows[1]!, 11.5)).toMatchObject({ offsetInShotSec: 6.5, inFreezeTail: true, sourceVideoTimeSec: 5 });

    // Finishing Pack SRT must round-trip 1:1 (0.000s drift).
    const packDir = path.join(root, "finishing-pack");
    const pack = await exportStandardFinishingPack({
      workspace: wsAfter, projectDir: wsAfter.dirPath, episodeId: epId, targetDir: packDir,
    });
    expect(pack.ok).toBe(true);
    const outCues = parseSrtCues(readFileSync(path.join(packDir, "subtitles.srt"), "utf8"));
    expect(outCues.map((c) => ({ s: c.startSec, e: c.endSec, t: c.text }))).toEqual(
      parseSrtCues(SPEECH_EXTENDED_SRT).map((c) => ({ s: c.startSec, e: c.endSec, t: c.text })),
    );

    // Formal MP4: duration ≈ 12.12s, cue 1 visible past 10s, cue 2 visible (not dropped).
    const digest = computeEpisodeExportSnapshotDigest(wsAfter, epId);
    store.withProjectDb(pid, (db) => { recordEpisodeReviewSignOff(db, epId, digest); });
    const outMp4 = path.join(root, "formal_speech_extended.mp4");
    const mp4 = await exportEpisodeToMp4({
      workspace: wsAfter, projectDir: wsAfter.dirPath, episodeId: epId, outputPath: outMp4,
      exportMode: "formal", runQc: true, projects: store, requireHumanSignOff: true,
    });
    expect(mp4.ok).toBe(true);
    expect(existsSync(outMp4)).toBe(true);
    const { stdout: durOut } = await runMediaBinary(ffprobe, [
      "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", outMp4,
    ]);
    expect(Number(durOut.trim())).toBeGreaterThan(12.0);

    const ys: Record<string, number> = {};
    for (const ts of ["7.5", "10.4", "11.5"]) {
      const png = path.join(root, `frame_${ts}.png`);
      await runMediaBinary(ffmpeg, [...BASE_FFMPEG, "-ss", ts, "-i", outMp4, "-frames:v", "1", png]);
      ys[ts] = await bottomBandMaxY(ffmpeg, png);
    }
    expect(ys["7.5"]).toBeLessThan(80); // before cue 1: clean slate
    expect(ys["10.4"]).toBeGreaterThan(180); // cue 1 still burned after the nominal 10s
    expect(ys["11.5"]).toBeGreaterThan(180); // cue 2 burned, not dropped
    const artifacts = process.env.AIVORA_PREVIEW_TEST_ARTIFACTS;
    if (artifacts) {
      store.closeAll(); mkdirSync(artifacts, { recursive: true });
      cpSync(root, path.join(artifacts, "second-speech"), { recursive: true });
      writeFileSync(path.join(artifacts, "second-speech.json"), JSON.stringify({ projectId: pid, episodeId: epId, timeline: preview.timeline, mp4DurationSec: Number(durOut.trim()) }, null, 2));
    }
  }, 120_000);
});
