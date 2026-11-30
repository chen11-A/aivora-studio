import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computePerformanceSheetDependencyDigest,
  evaluatePerformanceSheetState,
  extractAlignedShotScriptText,
  resolveAlignedShotScript,
} from "../../shared/performance-sheet";
import { buildOfflinePerformanceSheet } from "../skills/performance-sheet";
import { ProjectStore } from "../storage/project-store";
import { evaluateQcSignals } from "./export-qc";
import { resolveSpeechPreservingDurationSec } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { extractVideoLastFrame } from "./frame-extractor";
import { renderShotSeamPreview } from "./seam-preview";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function sampleCenterPixelRgb(ffmpegPath: string, imagePath: string): Promise<[number, number, number]> {
  const { stdout } = await runMediaBinary(ffmpegPath, [
    "-hide_banner",
    "-nostdin",
    "-i",
    imagePath,
    "-vf",
    "scale=1:1:flags=area",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "pipe:1",
  ]);
  const buf = Buffer.from(stdout, "latin1");
  return [buf[0] ?? 0, buf[1] ?? 0, buf[2] ?? 0];
}

describe("Batch 2 Audit Regressions: trimmed tail frame, zero areverse + real seam preview, story-first performance sheet, and precise QC", () => {
  it("1. extracts tail frame from the adopted trimOutSec window rather than raw video EOF", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-b2-tail-"));
    tempDirs.push(base);
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);

    // 0–2s RED (#dd2222), 2–4s BLUE (#2244dd)
    const clip = path.join(base, "red_then_blue.mp4");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0xdd2222:s=320x180:r=24:d=2",
      "-f", "lavfi", "-i", "color=c=0x2244dd:s=320x180:r=24:d=2",
      "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
      "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip,
    ]);

    const trimmedTail = await extractVideoLastFrame({
      videoAbsPath: clip,
      projectDir: base,
      aspectRatio: "16:9",
      seekEndSec: 1.4,
    });
    const [rTrim, , bTrim] = await sampleCenterPixelRgb(ff.ffmpegPath!, path.join(base, trimmedTail.mediaPath));
    // Must come from the RED adopted window (R >> B), NOT the BLUE raw EOF!
    expect(rTrim).toBeGreaterThan(160);
    expect(bTrim).toBeLessThan(80);

    const eofTail = await extractVideoLastFrame({
      videoAbsPath: clip,
      projectDir: base,
      aspectRatio: "16:9",
    });
    const [rEof, , bEof] = await sampleCenterPixelRgb(ff.ffmpegPath!, path.join(base, eofTail.mediaPath));
    expect(bEof).toBeGreaterThan(160);
    expect(rEof).toBeLessThan(80);
  }, 45_000);

  it("2. removes areverse completely from audio-seam.ts and renders a real FFmpeg seam preview clip using real handles", async () => {
    const audioSeamSrc = readFileSync(path.resolve("src/main/media/audio-seam.ts"), "utf8");
    expect(audioSeamSrc).not.toContain("areverse");

    const base = mkdtempSync(path.join(tmpdir(), "aivora-b2-seam-"));
    tempDirs.push(base);
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);

    const projects = new ProjectStore(path.join(base, "ws"));
    const created = projects.createProject({ name: "真实接缝预览验收", aspectRatio: "16:9" });
    const epId = created.episodes[0]!.id;
    const scId = created.scenes[0]!.id;
    const shot1 = created.shots[0]!;
    const shot2 = projects.createShot({ projectId: created.project.id, episodeId: epId, sceneId: scId });

    // Clip 1: 3s video (adopted trim [0, 2.0s] -> 1.0s real post-trim handle available for L-Cut!)
    const clip1 = path.join(base, "c1.mp4");
    const clip2 = path.join(base, "c2.mp4");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x1d4ed8:s=320x180:r=24:d=3",
      "-f", "lavfi", "-i", "sine=frequency=320:sample_rate=48000:duration=3",
      "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip1,
    ]);
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x047857:s=320x180:r=24:d=3",
      "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=3",
      "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip2,
    ]);

    projects.importShotTakeFromPath({ projectId: created.project.id, shotId: shot1.id, kind: "video", sourceFilePath: clip1 });
    projects.importShotTakeFromPath({ projectId: created.project.id, shotId: shot2.id, kind: "video", sourceFilePath: clip2 });
    projects.updateShot({
      projectId: created.project.id, shotId: shot1.id, durationSec: 2, trimInSec: 0, trimOutSec: 2,
      seamTransitionType: "dissolve", seamTransitionSec: 0.4, audioJcutSec: -0.4,
    });
    projects.updateShot({
      projectId: created.project.id, shotId: shot2.id, durationSec: 2, trimInSec: 0.5, trimOutSec: 2.5,
    });

    const ws = projects.openProject(created.project.id);
    const preview = await renderShotSeamPreview({
      workspace: ws,
      projectDir: ws.dirPath,
      episodeId: epId,
      shotId: shot1.id,
    });
    expect(preview.ok).toBe(true);
    expect(preview.mediaPath).toMatch(/^\.cache\/seam-previews\/seam_/);
    const absPreview = path.join(ws.dirPath, preview.mediaPath!);
    expect(existsSync(absPreview)).toBe(true);
    expect(preview.durationSec).toBeGreaterThanOrEqual(3.2);
    expect(preview.durationSec).toBeLessThanOrEqual(4.0);

    // Second call hits cache cleanly
    const cached = await renderShotSeamPreview({
      workspace: ws,
      projectDir: ws.dirPath,
      episodeId: epId,
      shotId: shot1.id,
    });
    expect(cached.ok).toBe(true);
    expect(cached.mediaPath).toBe(preview.mediaPath);

    projects.closeAll();
  }, 60_000);

  it("3. preserves story order & negations in offline performance sheet, handles script paragraph drift cleanly, and flags aspectRatio changes as needs_review", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-b2-perf-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    const created = projects.createProject({ name: "表演单保剧情验收", aspectRatio: "16:9" });
    const epId = created.episodes[0]!.id;
    const scId = created.scenes[0]!.id;
    const s1 = created.shots[0]!;
    const s2 = projects.createShot({ projectId: created.project.id, episodeId: epId, sceneId: scId });
    const s3 = projects.createShot({ projectId: created.project.id, episodeId: epId, sceneId: scId });

    // A. "只动眼睛、不回头" vs "停一下再回头" MUST differ and honor negation!
    projects.updateShot({
      projectId: created.project.id, shotId: s1.id, durationSec: 4, scale: "近景", cameraMove: "固定",
      visualPrompt: "听见门外动静，只动眼睛、不回头",
    });
    projects.updateShot({
      projectId: created.project.id, shotId: s2.id, durationSec: 4, scale: "近景", cameraMove: "固定",
      visualPrompt: "听见门外动静，停一下再回头",
    });
    // B. "放钥匙、收手、听门响才抬眼" MUST preserve all 3 actions in chronological order!
    projects.updateShot({
      projectId: created.project.id, shotId: s3.id, durationSec: 5, scale: "中景", cameraMove: "固定",
      visualPrompt: "放钥匙、收手、听门响才抬眼",
    });

    const ws = projects.openProject(created.project.id);
    const sh1 = ws.shots.find((s) => s.id === s1.id)!;
    const sh2 = ws.shots.find((s) => s.id === s2.id)!;
    const sh3 = ws.shots.find((s) => s.id === s3.id)!;

    const sheetEyesOnly = buildOfflinePerformanceSheet(ws, sh1);
    const sheetTurnBack = buildOfflinePerformanceSheet(ws, sh2);
    const sheetComposite = buildOfflinePerformanceSheet(ws, sh3);

    const eyesText = sheetEyesOnly.beats.map((b) => b.action).join(" ") + sheetEyesOnly.endingState;
    const turnText = sheetTurnBack.beats.map((b) => b.action).join(" ") + sheetTurnBack.endingState;
    expect(eyesText).not.toBe(turnText);
    expect(sheetEyesOnly.keepConstraints.join(" ")).toContain("不回头");
    expect(eyesText).not.toContain("颈部与头部缓缓跟进回望");
    expect(turnText).toContain("回望");

    const compActions = sheetComposite.beats.map((b) => b.action);
    expect(compActions.length).toBeGreaterThanOrEqual(3);
    expect(compActions[0]).toContain("放钥匙");
    expect(compActions[1]).toContain("收手");
    expect(compActions[2]).toContain("听门响");

    // C. Script paragraph insertion drift: anchor locates real paragraph (never steals another scene!) & marks needs_review
    projects.updateEpisode({
      projectId: created.project.id,
      episodeId: epId,
      scriptText: "场一：玄关黄昏。\n林晚把铜钥匙轻轻放在玄关木桌上，收手听见门外声响。",
      sourceAnchors: [
        { paragraphIndex: 0, excerpt: "场一：玄关黄昏。" },
        { paragraphIndex: 1, excerpt: "林晚把铜钥匙轻轻放在玄关木桌上" },
      ],
    });
    projects.updateShot({
      projectId: created.project.id,
      shotId: s3.id,
      sourceSpan: { paragraphStart: 1, paragraphEnd: 1 },
    });
    const wsAnchored = projects.openProject(created.project.id);
    const anchoredShot = wsAnchored.shots.find((s) => s.id === s3.id)!;
    expect(extractAlignedShotScriptText(wsAnchored, anchoredShot)).toContain("铜钥匙");
    const savedSheet = buildOfflinePerformanceSheet(wsAnchored, anchoredShot);
    projects.updateShot({ projectId: created.project.id, shotId: s3.id, performanceSheet: savedSheet });

    // Insert a brand-new unrelated paragraph at index 0 -> paragraphStart=1 now sits on old paragraph 0!
    projects.updateEpisode({
      projectId: created.project.id,
      episodeId: epId,
      scriptText: "新增序场：街头大雨倾盆。\n场一：玄关黄昏。\n林晚把铜钥匙轻轻放在玄关木桌上，收手听见门外声响。",
    });
    const wsShifted = projects.openProject(created.project.id);
    const shiftedShot = wsShifted.shots.find((s) => s.id === s3.id)!;
    const alignedAfterInsert = resolveAlignedShotScript(wsShifted, shiftedShot);
    expect(alignedAfterInsert.status).toBe("shifted");
    expect(alignedAfterInsert.text).toContain("铜钥匙");
    expect(alignedAfterInsert.text).not.toContain("场一：玄关黄昏");
    // Preserves saved sheet & flags needs_review!
    expect(shiftedShot.performanceSheet?.intent).toBe(savedSheet.intent);
    expect(evaluatePerformanceSheetState(wsShifted, shiftedShot).status).toBe("needs_review");

    // D. Switching project aspectRatio (16:9 -> 9:16) marks saved performance sheet as needs_review without deleting it!
    const digest169 = computePerformanceSheetDependencyDigest(wsShifted, shiftedShot);
    projects.updateShot({
      projectId: created.project.id,
      shotId: s3.id,
      performanceSheet: { ...savedSheet, dependencyDigest: digest169 },
    });
    const wsReady169 = projects.openProject(created.project.id);
    expect(evaluatePerformanceSheetState(wsReady169, wsReady169.shots.find((s) => s.id === s3.id)!).status).toBe("ready");

    projects.updateProjectSettings({ projectId: created.project.id, aspectRatio: "9:16" });
    const ws916 = projects.openProject(created.project.id);
    const shot916 = ws916.shots.find((s) => s.id === s3.id)!;
    expect(shot916.performanceSheet?.intent).toBe(savedSheet.intent);
    expect(evaluatePerformanceSheetState(ws916, shot916).status).toBe("needs_review");

    projects.closeAll();
  });

  it("4. merges overlapping black+freeze QC alerts and only relaxes freeze checks during actual spoken windows", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-b2-qc-"));
    tempDirs.push(base);
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);

    // A. Black + freeze overlap at [1.0, 3.0] -> single black issue, zero duplicate freeze issue!
    const reportOverlap = evaluateQcSignals({
      durationSec: 6,
      hasAudioStream: true,
      blackIntervals: [{ start: 1.0, end: 3.0 }],
      freezeIntervals: [{ start: 1.0, end: 3.0 }],
      silenceIntervals: [],
      integratedLufs: -16,
      truePeakDbtp: -1.5,
      shotWindows: [{ shotId: "sh_1", shotIndex: 1, shotTitle: "镜1", startSec: 0, endSec: 6 }],
      dialogueIntervals: [],
      loudnessNormalized: true,
    });
    expect(reportOverlap.issues.filter((i) => i.type === "black")).toHaveLength(1);
    expect(reportOverlap.issues.filter((i) => i.type === "freeze")).toHaveLength(0);

    // B. 8s shot with ONLY 1.5s spoken dialogue -> freeze AFTER speech at [2.0, 5.8] (3.8s) MUST be caught!
    const reportExactSpeech = evaluateQcSignals({
      durationSec: 8,
      hasAudioStream: true,
      blackIntervals: [],
      freezeIntervals: [
        { start: 0.0, end: 1.5 }, // during speech -> exempted
        { start: 2.0, end: 5.8 }, // 3.8s silent freeze after speech ended -> MUST flag!
      ],
      silenceIntervals: [],
      integratedLufs: -16,
      truePeakDbtp: -1.5,
      shotWindows: [{ shotId: "sh_1", shotIndex: 1, shotTitle: "镜1", startSec: 0, endSec: 8 }],
      dialogueIntervals: [{ start: 0.0, end: 1.5 }],
      loudnessNormalized: true,
    });
    const freezes = reportExactSpeech.issues.filter((i) => i.type === "freeze");
    expect(freezes).toHaveLength(1);
    expect(freezes[0]!.timeSec).toBeCloseTo(2.0, 1);

    // C. Verify resolveSpeechPreservingDurationSec returns real 1.5s spokenDurationSec for 1.5s WAV inside 8s shot
    const wav15 = path.join(base, "short_15.wav");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.5",
      "-c:a", "pcm_s16le", wav15,
    ]);
    const timing = await resolveSpeechPreservingDurationSec({
      nominalDurationSec: 8,
      speechTake: {
        id: "tk_sp", shotId: "sh_1", kind: "speech", versionNumber: 1,
        mediaPath: "short_15.wav", mediaSha256: null, promptSnapshot: "", providerInfo: "",
        isSelected: true, durationSec: 1.5, createdAt: new Date().toISOString(),
      },
      dialogueText: "别回头。",
      projectDir: base,
      ffprobePath: ff.ffprobePath!,
    });
    expect(timing.renderDurationSec).toBe(8);
    expect(timing.spokenDurationSec).toBeCloseTo(1.5, 1);
  }, 45_000);
});
