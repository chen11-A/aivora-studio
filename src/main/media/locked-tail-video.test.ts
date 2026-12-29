import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fitFilter } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { renderLockedTail } from "./locked-tail-video";

let root: string, ffmpeg: string, ffprobe: string, sourcePath: string;
const timing = { durationSec: 4, lockUntilSec: 2.1, edit: { mode: "fit" as const } };
async function clip(name: string, size: string, seconds: number, fps = 24) {
  const file = path.join(root, name + ".mp4");
  await runMediaBinary(ffmpeg, [
    "-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc2=s=" + size + ":r=" + fps + ":d=" + seconds,
    "-f", "lavfi", "-i", "anullsrc=d=" + seconds, "-c:a", "aac", "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-threads", "2", "-preset", "ultrafast", "-qp", "0", file,
  ]);
  return file;
}
async function hashes(file: string, vf = "null") {
  const { stdout } = await runMediaBinary(ffmpeg, [
    "-v", "error", "-nostdin", "-i", file, "-map", "0:v:0", "-vf", vf, "-f", "framemd5", "-",
  ]);
  return stdout.split(/\r?\n/).filter(l => l.startsWith("0,")).map(l => l.split(",").at(-1)?.trim());
}

beforeAll(async () => {
  const tools = await probeFfmpegStatus();
  if (!tools.ffmpegPath || !tools.ffprobePath) throw new Error("需要 FFmpeg 和 FFprobe");
  ffmpeg = tools.ffmpegPath;
  ffprobe = tools.ffprobePath;
  root = await mkdtemp(path.join(tmpdir(), "locked-tail-"));
  sourcePath = await clip("source", "180x320", 4);
});
afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

it.each([4, 3, 2, 1])("锁定源片 51 帧，%s 秒素材精确覆盖余下 45 帧含首末帧", async seconds => {
  const tailPath = await clip("tail-" + seconds, "180x320", seconds);
  const outputPath = path.join(root, "result-" + seconds + ".mp4");
  const result = await renderLockedTail({ ...timing, sourcePath, tailPath, outputPath });
  expect(result).toEqual({ width: 180, height: 320, fps: 24, totalFrames: 96, lockedFrames: 51, tailFrames: 45 });
  const [source, tail, output] = await Promise.all([hashes(sourcePath), hashes(tailPath), hashes(outputPath)]);
  expect(output).toHaveLength(96);
  expect(output.slice(0, 51)).toEqual(source.slice(0, 51));
  expect(output[51]).toBe(tail[0]);
  expect(output.at(-1)).toBe(tail.at(-1));
  if (tail.length >= 45) {
    expect(output.slice(51)).toEqual(Array.from({ length: 45 }, (_, i) => tail[Math.round(i * (tail.length - 1) / 44)]));
  }
  const streams = await runMediaBinary(ffprobe, [
    "-v", "error", "-show_entries", "stream=codec_type,codec_name,pix_fmt,nb_frames,duration", "-of", "json", outputPath,
  ]);
  expect(JSON.parse(streams.stdout).streams).toEqual([expect.objectContaining({
    codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", nb_frames: "96", duration: "4.000000",
  })]);
});

it("高清同画幅回片保留末帧，软件映射 30 帧后锁定段像素逐帧不变", async () => {
  const tailPath = await clip("hd", "720x1280", 2, 30);
  const outputPath = path.join(root, "hd-fit.mp4");
  await renderLockedTail({ ...timing, sourcePath, tailPath, outputPath });
  const source = await hashes(sourcePath, fitFilter("9:16"));
  const result = await hashes(outputPath, fitFilter("9:16"));
  expect(result).toHaveLength(120);
  expect(result.slice(0, 63)).toEqual(source.slice(0, 63));
  expect(result[64]).not.toBe(source[64]);
  expect((await hashes(outputPath)).at(-1)).toBe((await hashes(tailPath, "scale=180:320:flags=lanczos")).at(-1));
});

it("拒绝画幅错配、改变原片时长、无尾段及覆盖既有文件", async () => {
  const tailPath = await clip("wide", "320x180", 2);
  const request = { ...timing, sourcePath, tailPath, outputPath: path.join(root, "no.mp4") };
  await expect(renderLockedTail(request)).rejects.toThrow(/宽高比/);
  await expect(renderLockedTail({ ...request, durationSec: 3 })).rejects.toThrow(/时长/);
  await expect(renderLockedTail({ ...request, lockUntilSec: 4 })).rejects.toThrow(/至少一帧/);
  await expect(readFile(request.outputPath)).rejects.toMatchObject({ code: "ENOENT" });
  const original = await readFile(sourcePath);
  await expect(renderLockedTail({ ...request, tailPath: sourcePath, outputPath: sourcePath })).rejects.toThrow();
  expect((await readFile(sourcePath)).equals(original)).toBe(true);
});

it("原速逐帧取窗，不重采样，不自动适配", async () => {
  const tailPath = await clip("native", "180x320", 3);
  const outputPath = path.join(root, "native-cut.mp4");
  await renderLockedTail({...timing,sourcePath,tailPath,outputPath,edit:{mode:"native",startFrame:1}});
  const frames = await hashes(outputPath);
  expect(frames.slice(51)).toEqual((await hashes(tailPath)).slice(1,46));
  await expect(renderLockedTail({...timing,sourcePath,tailPath,outputPath,edit:{mode:"native",startFrame:28}})).rejects.toThrow(/取窗/);
});
