import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { inspectAudioSeam } from "./fine-audio-seam";
import { fingerprint, MEDIA_TICKS_PER_SECOND as sec, runMedia } from "./process";

const tools = {
  ffmpegPath: process.env.AIVORA_V4_FFMPEG || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_V4_FFPROBE || process.env.FFPROBE_PATH || "ffprobe",
};
let dir: string;
let first: string, next: string;

async function makeVideo(name: string, source?: string) {
  const path = join(dir, name + ".mov");
  await runMedia(tools.ffmpegPath, [
    "-nostdin", "-v", "error", "-n", "-f", "lavfi", "-i", "color=size=160x90:rate=24:duration=2",
    ...(source ? ["-f", "lavfi", "-i", source, "-c:a", "pcm_s16le"] : []),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", path,
  ]);
  return path;
}
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "aivora-fine-seam-"));
  // A sustained event at the head and another 20 ms from the cut. The
  // anti-phase stereo signal would be lost in a mono analysis.
  const tone = "0.2*sin(2*PI*440*t)";
  const prior = "if(lt(t,0.3)+between(t,1.4,1.97999)," + tone + ",0)";
  first = await makeVideo("first", "aevalsrc='" + prior + "|-" + prior + "':s=48000:d=2");
  const incoming = "if(lt(t,0.04),0,if(between(t,0.90,1.4)," + tone + ",0.003*sin(2*PI*150*t)))";
  next = await makeVideo("next", "aevalsrc='" + incoming + "':s=48000:d=2");
}, 30000);
afterAll(async () => {
  if (dir) await rm(dir, {recursive:true, force:true});
});

it("measures the last event and the leading gap without rewriting either file", async () => {
  const before = await Promise.all([fingerprint(first), fingerprint(next)]);
  const result = await inspectAudioSeam(tools, first, next, 2 * sec, 2 * sec);
  expect(result.previous).toMatchObject({state:"measured", activityDistanceMs:20, quietMs:20});
  expect(result.current).toMatchObject({state:"measured", activityDistanceMs:900, quietMs:40});
  expect(result.notes.join(" ")).toMatch(/尾字.*40 毫秒接近静音.*底声突变.*920 毫秒/);
  expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  expect(await Promise.all([fingerprint(first), fingerprint(next)])).toEqual(before);
}, 30000);

it("uses only frames within the visible interval, not the end of the full clip", async () => {
  const result = await inspectAudioSeam(tools, first, next, sec, sec);
  expect(result.previous.quietMs).toBe(700);
  expect(result.previous.activityDistanceMs).toBe(700);
  expect(result.notes.join(" ")).not.toContain("尾字");
}, 30000);

it("distinguishes missing, truncated, and genuinely silent audio without inventing speech", async () => {
  const absent = await makeVideo("absent");
  const partial = await makeVideo("partial", "sine=sample_rate=48000:duration=1.95");
  const incomplete = await inspectAudioSeam(tools, absent, partial, 2 * sec, 2 * sec);
  expect(incomplete.previous.state).toBe("no-track");
  expect(incomplete.current.state).toBe("incomplete");
  expect(incomplete.notes.join(" ")).not.toMatch(/静音|尾字|相隔/);
  const silent = await makeVideo("silent", "anullsrc=r=48000:cl=stereo:d=2");
  const quiet = await inspectAudioSeam(tools, silent, silent, 2 * sec, 2 * sec);
  expect(quiet.current).toMatchObject({state:"measured", activityDistanceMs:null, quietMs:2000});
  expect(quiet.notes.join(" ")).not.toMatch(/尾字|底声突变|相隔/);
}, 30000);

it("rejects nonlocal inputs and unsupported cut windows", async () => {
  await expect(inspectAudioSeam(tools, "https://invalid.test/a.mov", next, sec, sec)).rejects.toThrow(/本地/);
  for (const end of [0, sec + 1, 3 * sec, 61 * sec, NaN]) {
    await expect(inspectAudioSeam(tools, first, next, end, sec)).rejects.toThrow(/声音接缝/);
  }
});
