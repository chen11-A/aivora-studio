import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { episodeSubtitleCutDigest, isEpisodeSubtitleTrackStale } from "../../shared/episode-subtitle-track";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { ProjectStore } from "../storage/project-store";
import { recordEpisodeReviewSignOff } from "./delivery-journal";
import { buildFinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { BASE_FFMPEG } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { exportStandardFinishingPack } from "./finishing-pack";
import { parseSrtCues, prepareEpisodeSrtTrack } from "./srt-parser";

const tempRoots: string[] = [];
const openedStores: ProjectStore[] = [];

function createTempStore(): { root: string; store: ProjectStore } {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-v251-srt-"));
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

async function makeSlateVideo(ffmpegPath: string, outPath: string, colorHex: string, durSec: number): Promise<void> {
  mkdirSync(path.dirname(outPath), { recursive: true });
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-f", "lavfi", "-i", `color=c=${colorHex}:s=640x360:r=30:d=${durSec}`,
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${durSec}`,
    "-vf", "drawbox=x=20+t*40:y=20:w=80:h=50:color=0x38bdf8@0.8:t=fill",
    "-af", "volume=-16dB",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
    "-shortest", outPath,
  ]);
}

async function measureBottomSubtitleBandMaxY(ffmpegPath: string, imgPath: string): Promise<number> {
  const { stdout, stderr } = await runMediaBinary(ffmpegPath, [
    "-hide_banner", "-nostdin", "-i", imgPath,
    "-vf", "crop=iw*0.8:ih*0.2:iw*0.1:ih*0.78,signalstats,metadata=print:file=-",
    "-f", "null", "-",
  ]);
  const combined = `${stdout}\n${stderr}`;
  const m = combined.match(/lavfi\.signalstats\.YMAX=(\d+)/);
  return m ? Number(m[1]) : 0;
}

describe("v2.5.1 Cross-Shot Episode SRT Import -> Export -> Timestamp Round-Trip", () => {
  it("1. Preserves 4–8s cross-shot cue across two 6s shots with 0.000s SRT round-trip drift, single Karaoke ASS event (no replay/flash), and real Formal MP4 burn in Shot 2", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const ffmpeg = ff.ffmpegPath!;
    const ffprobe = ff.ffprobePath!;

    const { root, store } = createTempStore();
    const ws0 = store.createProject({ name: "cross-shot-srt-roundtrip", aspectRatio: "16:9" });
    const epId = ws0.episodes[0]!.id;
    const scId = ws0.scenes[0]!.id;
    const sh1 = ws0.shots[0]!;
    const sh2 = store.createShot({ projectId: ws0.project.id, episodeId: epId, sceneId: scId });

    // Set Karaoke style to prove single continuous ASS Dialogue event (ZERO replay at t=6.0s!)
    store.updateProjectSettings({ projectId: ws0.project.id, subtitleStyle: "karaoke" });

    const vid1 = path.join(root, "shot1_6s.mp4");
    const vid2 = path.join(root, "shot2_6s.mp4");
    await makeSlateVideo(ffmpeg, vid1, "0x16202e", 6);
    await makeSlateVideo(ffmpeg, vid2, "0x1d192e", 6);

    store.updateShot({ projectId: ws0.project.id, shotId: sh1.id, durationSec: 6, trimInSec: 0, trimOutSec: 6, subtitle: "" });
    store.updateShot({ projectId: ws0.project.id, shotId: sh2.id, durationSec: 6, trimInSec: 0, trimOutSec: 6, subtitle: "" });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh1.id, kind: "video", sourceFilePath: vid1 });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh2.id, kind: "video", sourceFilePath: vid2 });

    const wsBeforeImport = store.openProject(ws0.project.id);
    const digestBefore = computeEpisodeExportSnapshotDigest(wsBeforeImport, epId);
    const epShots = wsBeforeImport.shots.filter((s) => s.episodeId === epId).sort((a, b) => a.orderIndex - b.orderIndex);

    // Exact user reproduction: two 6s shots + cue 2 spanning 4.0s -> 8.0s across the 6.0s cut!
    const importedSrt = [
      "\uFEFF1",
      "00:00:01,000 --> 00:00:03,000",
      "先别出声。",
      "",
      "2",
      "00:00:04,000 --> 00:00:08,000",
      "别回头，钥匙还在蓝布袋里。",
      "",
      "3",
      "00:00:09,200 --> 00:00:11,400",
      "快上车！",
      "",
    ].join("\r\n");

    const parsedIn = parseSrtCues(importedSrt);
    const prepared = prepareEpisodeSrtTrack({ epShots, srtCues: parsedIn });

    expect(prepared.cues).toHaveLength(3);
    expect(prepared.crossShotCount).toBe(1);
    expect(prepared.clippedCount).toBe(0);
    expect(prepared.droppedCount).toBe(0);
    expect(prepared.cues[1]!.startSec).toBe(4);
    expect(prepared.cues[1]!.endSec).toBe(8);
    expect(prepared.coveredShotIds).toEqual([sh1.id, sh2.id]);
    expect(prepared.message).toContain("跨镜连续字幕");

    // Persist episode.subtitleCues to SQLite (matching EPISODE_IMPORT_SRT_SUBTITLES IPC)
    store.withProjectDb(ws0.project.id, (db) => {
      db.run(
        `UPDATE episodes SET subtitle_cues_json = ?, subtitle_cut_digest = ?, updated_at = ? WHERE id = ?`,
        JSON.stringify(prepared.cues),
        episodeSubtitleCutDigest(wsBeforeImport, epId),
        new Date().toISOString(),
        epId,
      );
    });

    const wsAfterImport = store.openProject(ws0.project.id);
    expect(wsAfterImport.episodes[0]!.subtitleCues).toHaveLength(3);
    expect(isEpisodeSubtitleTrackStale(wsAfterImport, wsAfterImport.episodes[0])).toBe(false);
    expect(wsAfterImport.episodes[0]!.subtitleCues![1]!.startSec).toBe(4);
    expect(wsAfterImport.episodes[0]!.subtitleCues![1]!.endSec).toBe(8);

    // Snapshot digest MUST change when episode SRT track is imported
    const digestAfter = computeEpisodeExportSnapshotDigest(wsAfterImport, epId);
    expect(digestAfter).not.toBe(digestBefore);

    // Finalized Timeline Plan MUST carry all 3 cues continuously (no cut-splitting at 6.0s!)
    const plan = await buildFinalizedEpisodeTimelinePlan({
      workspace: wsAfterImport,
      projectDir: wsAfterImport.dirPath,
      episodeId: epId,
      ffprobePath: ffprobe,
    });
    expect(plan.cues.map((c) => [c.start, c.end, c.text])).toEqual([
      [1, 3, "先别出声。"],
      [4, 8, "别回头，钥匙还在蓝布袋里。"],
      [9.2, 11.4, "快上车！"],
    ]);

    // Export Finishing Pack -> parse exported subtitles.srt -> compare timestamps 1-to-1!
    const packDir = path.join(root, "finishing-pack");
    const pack = await exportStandardFinishingPack({
      workspace: wsAfterImport,
      projectDir: wsAfterImport.dirPath,
      episodeId: epId,
      targetDir: packDir,
    });
    expect(pack.ok).toBe(true);
    const exportedSrt = readFileSync(path.join(packDir, "subtitles.srt"), "utf8");
    const parsedOut = parseSrtCues(exportedSrt);
    expect(parsedOut.map((c) => ({ startSec: c.startSec, endSec: c.endSec, text: c.text }))).toEqual(
      parsedIn.map((c) => ({ startSec: c.startSec, endSec: c.endSec, text: c.text })),
    );

    // Exported Karaoke ASS MUST contain EXACTLY ONE Dialogue event for 4.00 -> 8.00 (no replay at 6.00!)
    const exportedAss = readFileSync(pack.assPath, "utf8");
    const crossDialogueLines = exportedAss
      .split("\n")
      .filter((line) => line.startsWith("Dialogue:") && line.includes("蓝"));
    expect(crossDialogueLines).toHaveLength(1);
    expect(crossDialogueLines[0]).toContain("0:00:04.00,0:00:08.00");

    // Export real Formal MP4 -> verify burned subtitle continues across t=6.0s cut at t=5.0s AND t=7.0s, absent at t=8.5s!
    store.withProjectDb(ws0.project.id, (db) => {
      recordEpisodeReviewSignOff(db, epId, digestAfter);
    });
    const outMp4 = path.join(root, "formal_cross_shot.mp4");
    const mp4Res = await exportEpisodeToMp4({
      workspace: wsAfterImport,
      projectDir: wsAfterImport.dirPath,
      episodeId: epId,
      outputPath: outMp4,
      exportMode: "formal",
      runQc: true,
      projects: store,
      requireHumanSignOff: true,
    });
    expect(mp4Res.ok).toBe(true);
    expect(existsSync(outMp4)).toBe(true);

    const frame5s = path.join(root, "frame_5s.png");
    const frame7s = path.join(root, "frame_7s.png");
    const frame85s = path.join(root, "frame_85s.png");
    for (const [ts, outPng] of [
      ["5.0", frame5s],
      ["7.0", frame7s],
      ["8.5", frame85s],
    ] as const) {
      await runMediaBinary(ffmpeg, [
        ...BASE_FFMPEG, "-ss", ts, "-i", outMp4, "-frames:v", "1", outPng,
      ]);
    }
    const maxY5 = await measureBottomSubtitleBandMaxY(ffmpeg, frame5s);
    const maxY7 = await measureBottomSubtitleBandMaxY(ffmpeg, frame7s);
    const maxY85 = await measureBottomSubtitleBandMaxY(ffmpeg, frame85s);
    expect(maxY5).toBeGreaterThan(180);  // Visible in Shot 1 (before cut)
    expect(maxY7).toBeGreaterThan(180);  // Still visible continuously in Shot 2 (after 6s cut!)
    expect(maxY85).toBeLessThan(80);     // Clean dark slate after 8.0s cue ends
  }, 120_000);

  it("2. Reports clipped & out-of-range cues honestly (never claims exact alignment when cues exceed episode duration)", () => {
    const { store } = createTempStore();
    const ws0 = store.createProject({ name: "honest-srt-clip-msg", aspectRatio: "16:9" });
    const epId = ws0.episodes[0]!.id;
    const scId = ws0.scenes[0]!.id;
    const sh1 = ws0.shots[0]!;
    const sh2 = store.createShot({ projectId: ws0.project.id, episodeId: epId, sceneId: scId });
    store.updateShot({ projectId: ws0.project.id, shotId: sh1.id, durationSec: 6, trimInSec: 0, trimOutSec: 6 });
    store.updateShot({ projectId: ws0.project.id, shotId: sh2.id, durationSec: 6, trimInSec: 0, trimOutSec: 6 });
    const ws = store.openProject(ws0.project.id);
    const epShots = ws.shots.filter((s) => s.episodeId === epId).sort((a, b) => a.orderIndex - b.orderIndex);

    const overflowSrt = [
      "1",
      "00:00:04,000 --> 00:00:08,000",
      "跨镜字幕完整保留。",
      "",
      "2",
      "00:00:10,000 --> 00:00:14,500",
      "这条超出分集末尾。",
      "",
      "3",
      "00:00:16,000 --> 00:00:18,000",
      "这条完全越界。",
      "",
    ].join("\n");

    const prepared = prepareEpisodeSrtTrack({ epShots, srtCues: parseSrtCues(overflowSrt) });
    expect(prepared.cues).toHaveLength(2);
    expect(prepared.cues[0]).toMatchObject({ startSec: 4, endSec: 8 });
    expect(prepared.cues[1]).toMatchObject({ startSec: 10, endSec: 12 });
    expect(prepared.crossShotCount).toBe(1);
    expect(prepared.clippedCount).toBe(1);
    expect(prepared.droppedCount).toBe(1);
    expect(prepared.message).not.toContain("已精确对齐");
    expect(prepared.message).toContain("1 条超出片尾已截断");
    expect(prepared.message).toContain("1 条超出总时长已忽略");
  });
});
