import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { scanFrameJumps } from "./frame-jump-scan";
import { runPostExportQc } from "./export-qc";

it("locates an internal abrupt change while excluding a declared hard cut", async () => {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) throw new Error("FFmpeg required");
  const base = mkdtempSync(path.join(tmpdir(), "aivora-frame-jump-"));
  try {
    const source = path.join(base, "fixture.mp4");
    await runMediaBinary(ff.ffmpegPath, ["-nostdin", "-y", "-f", "lavfi", "-i", "color=black:s=180x320:r=25:d=1", "-f", "lavfi", "-i", "color=white:s=180x320:r=25:d=1", "-f", "lavfi", "-i", "color=black:s=180x320:r=25:d=1", "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
    const result = await scanFrameJumps({ ffmpegPath: ff.ffmpegPath, mediaPath: source, startSec: 0, endSec: 3, declaredCutsSec: [1], cutToleranceSec: 0.04 });
    expect(result.some((jump) => Math.abs(jump.timeSec - 2) <= 0.04)).toBe(true);
    expect(result.some((jump) => Math.abs(jump.timeSec - 1) <= 0.04)).toBe(false);
    const qc = await runPostExportQc({ mp4Path: source, ffmpegPath: ff.ffmpegPath, durationSec: 3, hasAudioStream: false, shotWindows: [
      { shotId: "a", shotIndex: 1, shotTitle: "A", startSec: 0, endSec: 1 },
      { shotId: "b", shotIndex: 2, shotTitle: "B", startSec: 1, endSec: 3 },
    ], dialogueIntervals: [], loudnessNormalized: false });
    expect(qc.issues.some((issue) => issue.type === "frame_jump" && Math.abs(issue.timeSec - 2) <= 0.04)).toBe(true);
    expect(qc.issues.some((issue) => issue.type === "frame_jump" && Math.abs(issue.timeSec - 1) <= 0.04)).toBe(false);
  } finally { rmSync(base, { recursive: true, force: true }); }
}, 30_000);

it("checks across a 60-second chunk boundary without declaring the unscanned tail safe", async () => {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) throw new Error("FFmpeg required");
  const base = mkdtempSync(path.join(tmpdir(), "aivora-frame-jump-long-"));
  try {
    const source = path.join(base, "long.mp4");
    await runMediaBinary(ff.ffmpegPath, ["-nostdin", "-y", "-f", "lavfi", "-i", "color=black:s=180x320:r=4:d=60", "-f", "lavfi", "-i", "color=white:s=180x320:r=4:d=1", "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]", "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
    const qc = await runPostExportQc({ mp4Path: source, ffmpegPath: ff.ffmpegPath, durationSec: 61, hasAudioStream: false, shotWindows: [{ shotId: "long", shotIndex: 1, shotTitle: "长镜", startSec: 0, endSec: 61 }], dialogueIntervals: [], loudnessNormalized: false });
    expect(qc.issues.some((issue) => issue.type === "frame_jump" && Math.abs(issue.timeSec - 60) <= 0.25)).toBe(true);
    expect(qc.issues.some((issue) => issue.type === "frame_scan_incomplete")).toBe(false);
  } finally { rmSync(base, { recursive: true, force: true }); }
}, 60_000);
