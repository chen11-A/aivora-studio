import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inspectOutput } from "./index";
import type { MediaTools } from "../media";

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
const t = 240_000;
const expected = { totalFrames: 120, totalTicks: 4 * t, frameRate: { num: 30, den: 1 }, width: 64, height: 36 };
let root: string;
let clean: string;
let bad: string;
let silent: string;
let loud: string;
function ffmpeg(args: string[]) {
  const p = spawnSync(tools.ffmpegPath, ["-hide_banner", "-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1",
    "-filter_complex_threads", "1", ...args], { windowsHide: true });
  if (p.status !== 0) throw p.error ?? new Error(p.stderr.toString());
}

describe("actual FFmpeg output QC", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aivora-qc-"));
    clean = join(root, "clean.mp4"); bad = join(root, "black-freeze-silence.mp4");
    silent = join(root, "silent.mp4"); loud = join(root, "peak.mp4");
    ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=64x36:r=30:d=4", "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000:duration=4",
      "-af", "volume=5dB", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clean]);
    ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=64x36:r=30:d=1", "-f", "lavfi", "-i", "color=c=black:s=64x36:r=30:d=1",
      "-f", "lavfi", "-i", "color=c=blue:s=64x36:r=30:d=2", "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000:duration=1",
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=3", "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v];[3:a][4:a]concat=n=2:v=0:a=1[a]",
      "-map", "[v]", "-map", "[a]", "-r", "30", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", bad]);
    ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=64x36:r=30:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", silent]);
    ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=64x36:r=30:d=4", "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000:duration=4",
      "-af", "volume=20dB", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", loud]);
  }, 30_000);
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it("measures real output frame count/whole-audio loudness, no creative approval", async () => {
    const original = await readFile(clean);
    const report = await inspectOutput(clean, tools, { purpose: "production", expected });
    expect(report.probe).toMatchObject({ durationTick: 4 * t, video: { frameCount: 120, width: 64, height: 36 } });
    expect(report.expectedCompared).toBe(true);
    expect(report.technicalStatus).toBe("pass");
    expect(report.loudness.integratedLufs).toBeGreaterThan(-17);
    expect(report.loudness.integratedLufs).toBeLessThan(-15);
    expect(report.loudness.truePeakDbtp).toBeLessThan(-1.5);
    expect(report.productionReady).toBe(false);
    expect(report.creativeStatus).toBe("unreviewed");
    expect(await readFile(clean)).toEqual(original);
  }, 20_000);

  it("finds actual black/frozen tail/silent tail intervals and labels explicit intent", async () => {
    const report = await inspectOutput(bad, tools, { purpose: "animatic", expected, intentionalFreezes: [{ startTick: 2*t, endTick: 4*t }] });
    expect(report.purpose).toBe("animatic");
    expect(report.issues).toContainEqual(expect.objectContaining({ code: "black", interval: { startTick: t, endTick: 2*t } }));
    expect(report.issues).toContainEqual(expect.objectContaining({ code: "freeze", severity: "intentional", interval: { startTick: 2*t, endTick: 4*t } }));
    const silence = report.issues.find(i => i.code === "silence");
    expect(silence?.interval?.startTick).toBeGreaterThan(0.9*t);
    expect(silence?.interval?.startTick).toBeLessThan(1.2*t);
    expect(silence?.interval?.endTick).toBe(4*t);
    expect(report.productionReady).toBe(false);
  }, 20_000);

  it("blocks missing audio, mismatch and excessive measured true peak", async () => {
    const missing = await inspectOutput(silent, tools, { purpose: "production", expected: { ...expected, totalFrames: 121 } });
    expect(missing.technicalStatus).toBe("fail");
    expect(missing.issues.map(i => i.code)).toEqual(expect.arrayContaining(["expected-mismatch", "no-audio"]));
    const peak = await inspectOutput(loud, tools, { purpose: "production", expected });
    expect(peak.technicalStatus).toBe("fail");
    expect(peak.loudness.truePeakDbtp).toBeGreaterThan(-1.5);
    expect(peak.issues).toContainEqual(expect.objectContaining({ code: "true-peak", severity: "blocking" }));
  }, 20_000);

  it("returns a blocking decode issue for a non-media file, aborts without reporting success", async () => {
    const corrupt = join(root, "bad.mp4"); await writeFile(corrupt, "not a movie");
    const report = await inspectOutput(corrupt, tools, { purpose: "production" });
    expect(report.technicalStatus).toBe("fail"); expect(report.probe).toBeNull();
    expect(report.issues[0]?.code).toBe("decode");
    await expect(inspectOutput(clean, tools, { purpose: "production" }, AbortSignal.abort())).rejects.toThrow("取消");
  });
});
