import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateEpisodeExportReadiness,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import { planShotSplit, splitShotTextByTiming } from "../../shared/shot-split-math";
import { ProjectStore } from "../storage/project-store";
import { splitShotAtTimeInDb, unsplitShotInDb } from "../storage/shot-timeline-ops";
import { detectSpeechActivityWindows } from "./audio-contract";
import { runEpisodeContentAndSubtitleQc } from "./content-qc";
import { buildFinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { preflightEpisodeExport } from "./export-preflight";
import { BASE_FFMPEG } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";

const tempRoots: string[] = [];
const openedStores: ProjectStore[] = [];

function createTempStore(): { root: string; store: ProjectStore } {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-v241-split-"));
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
      // ignore cleanup errors
    }
  }
});

async function makeSilentVideo(ffmpegPath: string, outPath: string, durationSec: number): Promise<void> {
  mkdirSync(path.dirname(outPath), { recursive: true });
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-f", "lavfi", "-i", `testsrc2=size=320x180:rate=30:duration=${durationSec}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    outPath,
  ]);
}

async function makePausedSpeechWav(
  ffmpegPath: string,
  outPath: string,
  leadingSilenceSec: number,
  speechSec: number,
  trailingSilenceSec = 0.2,
): Promise<void> {
  mkdirSync(path.dirname(outPath), { recursive: true });
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-f", "lavfi", "-i", `anullsrc=r=48000:cl=stereo:d=${leadingSilenceSec}`,
    "-f", "lavfi", "-i", `sine=frequency=820:sample_rate=48000:duration=${speechSec}`,
    "-f", "lavfi", "-i", `anullsrc=r=48000:cl=stereo:d=${trailingSilenceSec}`,
    "-filter_complex",
    "[0:a]aformat=channel_layouts=stereo[s0];[1:a]aformat=channel_layouts=stereo,volume=+6dB[s1];[2:a]aformat=channel_layouts=stereo[s2];[s0][s1][s2]concat=n=3:v=0:a=1[out]",
    "-map", "[out]", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2",
    outPath,
  ]);
}

describe("v2.4.1 Speed-Split Duration Invariance & Honest Subtitle Split Alignment", () => {
  it("Issue 1: rejects 2s @ 2x split at 0.25s (never inflates 1.0s to 1.25s) and enforces zero total-duration drift across ALL playback rates and freeze tails", () => {
    // Exact user reproduction: 2s source @ 2.0x = 1.00s playback, split at 0.25s MUST BE REJECTED!
    const fast2xShot = {
      durationSec: 2,
      trimInSec: 0,
      trimOutSec: 2,
      playbackRate: 2.0,
      freezeTailSec: 0,
    };
    expect(resolveShotTrimWindow(fast2xShot).effectiveDurationSec).toBe(1.0);
    const badCut = planShotSplit(fast2xShot, 0.25);
    expect(badCut.ok).toBe(false);

    // Same 2s @ 2.0x cut at 0.50s MUST succeed with 0.50s + 0.50s = 1.00s EXACT!
    const goodCut = planShotSplit(fast2xShot, 0.5);
    expect(goodCut.ok).toBe(true);
    if (goodCut.ok) {
      expect(goodCut.partAWin.effectiveDurationSec).toBe(0.5);
      expect(goodCut.partBWin.effectiveDurationSec).toBe(0.5);
      expect(goodCut.partAWin.effectiveDurationSec + goodCut.partBWin.effectiveDurationSec).toBe(1.0);
    }

    // Slow-motion mirror case: 2s @ 0.5x = 4.00s playback, split at 0.50s MUST BE REJECTED (would clamp 0.25s source -> 1.0s + 3.5s = 4.5s)!
    const slow05xShot = {
      durationSec: 2,
      trimInSec: 0,
      trimOutSec: 2,
      playbackRate: 0.5,
      freezeTailSec: 0,
    };
    expect(planShotSplit(slow05xShot, 0.5).ok).toBe(false);
    const slowGood = planShotSplit(slow05xShot, 1.0);
    expect(slowGood.ok).toBe(true);
    if (slowGood.ok) {
      expect(slowGood.partAWin.effectiveDurationSec + slowGood.partBWin.effectiveDurationSec).toBe(4.0);
    }

    // Freeze tail case: 2s @ 1.0x + 1.0s freeze = 3.00s total; cut at 1.70s or 2.30s MUST BE REJECTED!
    const freezeShot = {
      durationSec: 2,
      trimInSec: 0,
      trimOutSec: 2,
      playbackRate: 1.0,
      freezeTailSec: 1.0,
    };
    expect(planShotSplit(freezeShot, 1.7).ok).toBe(false);
    expect(planShotSplit(freezeShot, 2.3).ok).toBe(false);
    const freezeGood = planShotSplit(freezeShot, 1.0);
    expect(freezeGood.ok).toBe(true);
    if (freezeGood.ok) {
      expect(freezeGood.partAWin.effectiveDurationSec).toBe(1.0);
      expect(freezeGood.partBWin.effectiveDurationSec).toBe(2.0);
    }

    // Exhaustive invariant sweep across ALL 6 speeds, multiple durations, freeze tails, and split offsets:
    // WHENEVER planShotSplit allows a split, total effective duration MUST equal origWin.effectiveDurationSec with 0.00s drift!
    const speeds = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0];
    const sourceDurs = [1.0, 1.5, 2.0, 3.0, 4.0, 6.0];
    const freezes = [0, 0.5, 1.0];
    let allowedCount = 0;
    for (const playbackRate of speeds) {
      for (const durationSec of sourceDurs) {
        for (const freezeTailSec of freezes) {
          const shot = { durationSec, trimInSec: 0, trimOutSec: durationSec, playbackRate, freezeTailSec };
          const origWin = resolveShotTrimWindow(shot);
          for (let offset = 0.1; offset < origWin.effectiveDurationSec; offset += 0.15) {
            const plan = planShotSplit(shot, Number(offset.toFixed(2)));
            if (!plan.ok) continue;
            allowedCount += 1;
            expect(plan.partAWin.effectiveDurationSec).toBeGreaterThanOrEqual(0.5);
            expect(plan.partBWin.activePlaybackSec).toBeGreaterThanOrEqual(0.5);
            expect(plan.partADur).toBeGreaterThanOrEqual(0.5);
            expect(plan.partBDur).toBeGreaterThanOrEqual(0.5);
            expect(
              Number((plan.partAWin.effectiveDurationSec + plan.partBWin.effectiveDurationSec).toFixed(2)),
            ).toBe(origWin.effectiveDurationSec);
          }
        }
      }
    }
    expect(allowedCount).toBeGreaterThan(200);

    // Also verify DB enforcement rejects the 2s @ 2x split at 0.25s and preserves DB cleanly!
    const { store } = createTempStore();
    const ws0 = store.createProject({ name: "speed-split-db", aspectRatio: "16:9" });
    const sh1 = ws0.shots[0]!;
    store.updateShot({
      projectId: ws0.project.id,
      shotId: sh1.id,
      durationSec: 2,
      trimInSec: 0,
      trimOutSec: 2,
      playbackRate: 2,
      freezeTailSec: 0,
    });
    expect(() =>
      store.withProjectDb(ws0.project.id, (db) =>
        splitShotAtTimeInDb(db, { projectId: ws0.project.id, shotId: sh1.id, splitOffsetSec: 0.25 }),
      ),
    ).toThrow(/0\.5 秒/);
  });

  it("Issue 2A: splits strictly by explicit dialogueCues timestamps (3s leading silence cut at 2s puts ZERO subtitle on Part A and exact 3.0–5.8s cue on Part B)", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffprobePath).toBeTruthy();

    const { store } = createTempStore();
    const ws0 = store.createProject({ name: "timed-cue-split", aspectRatio: "16:9" });
    const epId = ws0.episodes[0]!.id;
    const sh1 = ws0.shots[0]!;

    // Exact user sentence: 6s shot, 0–3s silence, 3.0–5.8s spoken line
    store.updateShot({
      projectId: ws0.project.id,
      shotId: sh1.id,
      durationSec: 6,
      trimInSec: 0,
      trimOutSec: 6,
      speaker: "林晚",
      dialogue: "别回头，钥匙还在蓝布袋里。",
      subtitle: "别回头，钥匙还在蓝布袋里。",
      dialogueCues: [{ startSec: 3.0, endSec: 5.8, text: "别回头，钥匙还在蓝布袋里。" }],
    });

    const splitRes = store.withProjectDb(ws0.project.id, (db) =>
      splitShotAtTimeInDb(db, { projectId: ws0.project.id, shotId: sh1.id, splitOffsetSec: 2.0 }),
    );
    expect(splitRes.subtitleAlignment).toBe("aligned");

    const wsSplit = store.openProject(ws0.project.id);
    const epShots = wsSplit.shots
      .filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const partA = epShots[0]!;
    const partB = epShots[1]!;

    // Part A (0–2s) is silent -> MUST NOT prematurely show "别回头"
    expect(partA.dialogue).toBe("");
    expect(partA.subtitle).toBe("");
    expect(partA.dialogueCues).toEqual([]);
    expect(partA.subtitleAlignmentStatus).toBe("aligned");

    // Part B (2–6s) keeps the full sentence anchored at [1.0, 3.8] (= global 3.0..5.8s)!
    expect(partB.dialogue).toBe("别回头，钥匙还在蓝布袋里。");
    expect(partB.subtitle).toBe("别回头，钥匙还在蓝布袋里。");
    expect(partB.dialogueCues).toEqual([{ startSec: 1.0, endSec: 3.8, text: "别回头，钥匙还在蓝布袋里。" }]);
    expect(partB.subtitleAlignmentStatus).toBe("aligned");

    // Finalized episode timeline plan MUST emit subtitle strictly at 3.0..5.8s (NOT 0..2s or 2..3s)!
    const plan = await buildFinalizedEpisodeTimelinePlan({
      workspace: wsSplit,
      projectDir: wsSplit.dirPath,
      episodeId: epId,
      ffprobePath: ff.ffprobePath!,
    });
    expect(plan.cues).toHaveLength(1);
    expect(plan.cues[0]!.text).toBe("别回头，钥匙还在蓝布袋里。");
    expect(plan.cues[0]!.start).toBeCloseTo(3.0, 2);
    expect(plan.cues[0]!.end).toBeCloseTo(5.8, 2);

    // Multi-clause cues cut cleanly between clauses stay aligned on both halves
    const multi = splitShotTextByTiming({
      dialogue: "别回头，钥匙还在蓝布袋里。",
      subtitle: "别回头，钥匙还在蓝布袋里。",
      dialogueCues: [
        { startSec: 0.2, endSec: 1.4, text: "别回头，" },
        { startSec: 3.2, endSec: 5.6, text: "钥匙还在蓝布袋里。" },
      ],
      splitTimelineSec: 2.0,
      totalDurationSec: 6.0,
    });
    expect(multi.overallAlignment).toBe("aligned");
    expect(multi.partASubtitle).toBe("别回头，");
    expect(multi.partBSubtitle).toBe("钥匙还在蓝布袋里。");
    expect(multi.partBCues).toEqual([{ startSec: 1.2, endSec: 3.6, text: "钥匙还在蓝布袋里。" }]);
  });

  it("Issue 2B: detects 3s leading silence in real FFmpeg speech WAV so splitting at 2s puts ZERO premature subtitle on Part A", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const ffmpeg = ff.ffmpegPath!;

    const { root, store } = createTempStore();
    const ws0 = store.createProject({ name: "real-pause-speech-split", aspectRatio: "16:9" });
    const epId = ws0.episodes[0]!.id;
    const sh1 = ws0.shots[0]!;

    const vidPath = path.join(root, "shot6s.mp4");
    const wavPath = path.join(root, "speech_3s_pause.wav");
    await makeSilentVideo(ffmpeg, vidPath, 6.0);
    // Real audio: 3.0s silence followed by 2.8s speech + 0.2s tail = 6.0s total
    await makePausedSpeechWav(ffmpeg, wavPath, 3.0, 2.8, 0.2);

    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh1.id, kind: "video", sourceFilePath: vidPath });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh1.id, kind: "speech", sourceFilePath: wavPath });
    store.updateShot({
      projectId: ws0.project.id,
      shotId: sh1.id,
      durationSec: 6,
      trimInSec: 0,
      trimOutSec: 6,
      speaker: "林晚",
      dialogue: "别回头，钥匙还在蓝布袋里。",
      subtitle: "别回头，钥匙还在蓝布袋里。",
    });

    // Run the exact FFmpeg speech-activity detector used by SHOT_SPLIT IPC
    const speechWindows = await detectSpeechActivityWindows({
      audioPath: wavPath,
      totalDurationSec: 6.0,
      ffmpegPath: ffmpeg,
      run: (cmd, args) => runMediaBinary(cmd, args),
    });
    expect(speechWindows.length).toBeGreaterThanOrEqual(1);
    expect(speechWindows[0]!.start).toBeGreaterThanOrEqual(2.8);

    const splitRes = store.withProjectDb(ws0.project.id, (db) =>
      splitShotAtTimeInDb(db, {
        projectId: ws0.project.id,
        shotId: sh1.id,
        splitOffsetSec: 2.0,
        speechActivityWindows: speechWindows,
      }),
    );
    expect(splitRes.subtitleAlignment).toBe("aligned");

    const wsSplit = store.openProject(ws0.project.id);
    const epShots = wsSplit.shots
      .filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(epShots[0]!.subtitle).toBe("");
    expect(epShots[0]!.dialogue).toBe("");
    expect(epShots[0]!.subtitleAlignmentStatus).toBe("aligned");
    expect(epShots[1]!.subtitle).toBe("别回头，钥匙还在蓝布袋里。");
    expect(epShots[1]!.subtitleAlignmentStatus).toBe("aligned");
    expect(epShots[1]!.dialogueCues?.length).toBe(1);
    expect(epShots[1]!.dialogueCues![0]!.startSec).toBeGreaterThanOrEqual(0.8);
  }, 45_000);

  it("Issue 2C: without timestamps or silence isolation, NEVER treats guessed split subtitles as aligned — blocks formal readiness & Content QC until reviewed or undone", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath).toBeTruthy();
    const ffmpeg = ff.ffmpegPath!;

    const { root, store } = createTempStore();
    const ws0 = store.createProject({ name: "untimed-split-honesty", aspectRatio: "16:9" });
    const epId = ws0.episodes[0]!.id;
    const sh1 = ws0.shots[0]!;

    const vidPath = path.join(root, "shot6s.mp4");
    const wavPath = path.join(root, "speech_continuous.wav");
    await makeSilentVideo(ffmpeg, vidPath, 6.0);
    await makePausedSpeechWav(ffmpeg, wavPath, 0.05, 5.8, 0.15);

    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh1.id, kind: "video", sourceFilePath: vidPath });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh1.id, kind: "speech", sourceFilePath: wavPath });
    store.updateShot({
      projectId: ws0.project.id,
      shotId: sh1.id,
      durationSec: 6,
      trimInSec: 0,
      trimOutSec: 6,
      speaker: "林晚",
      dialogue: "别回头，钥匙还在蓝布袋里。",
      subtitle: "别回头，钥匙还在蓝布袋里。",
    });

    // Split with NO dialogueCues and NO silence-isolated audio -> MUST mark needs_review!
    const splitRes = store.withProjectDb(ws0.project.id, (db) =>
      splitShotAtTimeInDb(db, { projectId: ws0.project.id, shotId: sh1.id, splitOffsetSec: 2.0 }),
    );
    expect(splitRes.subtitleAlignment).toBe("needs_review");

    const wsSplit = store.openProject(ws0.project.id);
    const epShots = wsSplit.shots
      .filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const partA = epShots[0]!;
    const partB = epShots[1]!;
    expect(partA.subtitleAlignmentStatus).toBe("needs_review");
    expect(partB.subtitleAlignmentStatus).toBe("needs_review");

    // Formal export readiness MUST refuse to treat guessed subtitles as ready!
    const readiness = evaluateEpisodeExportReadiness(wsSplit, epId);
    expect(readiness.canExport).toBe(true); // preview allowed so user can inspect
    expect(readiness.canFormalExport).toBe(false);
    expect(readiness.formalBlockingIssues.filter((i) => i.reason === "拆镜字幕待核对")).toHaveLength(2);

    // F14 Content QC MUST flag unaligned_split_subtitle errors!
    const cqc = runEpisodeContentAndSubtitleQc({ workspace: wsSplit, episodeId: epId });
    expect(cqc.ok).toBe(false);
    expect(cqc.issues.filter((i) => i.category === "unaligned_split_subtitle")).toHaveLength(2);

    // Preflight MUST emit alignment warnings!
    const pf = await preflightEpisodeExport({ workspace: wsSplit, projectDir: wsSplit.dirPath, episodeId: epId });
    expect(pf.warnings.filter((w) => w.includes("字幕尚未与配音对齐"))).toHaveLength(2);

    // Ctrl+Z unsplit restores original aligned state atomically!
    store.withProjectDb(ws0.project.id, (db) =>
      unsplitShotInDb(db, {
        projectId: ws0.project.id,
        firstShotId: splitRes.firstShotId,
        secondShotId: splitRes.secondShotId,
        snapshot: splitRes.snapshot,
      }),
    );
    const wsUndone = store.openProject(ws0.project.id);
    const restored = wsUndone.shots.find((s) => s.id === sh1.id)!;
    expect(restored.subtitle).toBe("别回头，钥匙还在蓝布袋里。");
    expect(restored.subtitleAlignmentStatus).toBe("aligned");

    // Re-split, then protect the independently reviewed subtitles from stale undo.
    const second = store.withProjectDb(ws0.project.id, db =>
      splitShotAtTimeInDb(db, { projectId: ws0.project.id, shotId: sh1.id, splitOffsetSec: 2.0 }));
    // Confirming/editing both halves clears needs_review and unlocks formal export!
    store.updateShot({ projectId: ws0.project.id, shotId: partA.id, subtitle: "别回头，", subtitleAlignmentStatus: "aligned" });
    store.updateShot({ projectId: ws0.project.id, shotId: second.secondShotId, subtitle: "钥匙还在蓝布袋里。", subtitleAlignmentStatus: "aligned" });
    const wsReviewed = store.openProject(ws0.project.id);
    expect(evaluateEpisodeExportReadiness(wsReviewed, epId).canFormalExport).toBe(true);
    expect(runEpisodeContentAndSubtitleQc({ workspace: wsReviewed, episodeId: epId }).ok).toBe(true);

    expect(() => store.withProjectDb(ws0.project.id, db =>
      unsplitShotInDb(db, { projectId: ws0.project.id, ...second }))).toThrow(/撤销拆镜/);
    expect(store.openProject(ws0.project.id).shots).toEqual(wsReviewed.shots);
  }, 45_000);
});
