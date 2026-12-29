import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { runFfmpegWithFilterScript } from "./filter-script";
import { injectVaapiDeviceAndUploadArgs } from "./hw-encoder";

const params = {
  ffmpegPath: "ffmpeg",
  beforeFilterArgs: ["-i", "clip.mov"],
  filterComplex: "[0:a]anull[out]",
  afterFilterArgs: ["-map", "[out]", "mix.wav"],
};

it("uses a UTF-8 file for large graphs, falls back only on an unsupported option and removes it", async () => {
  const calls: string[][] = [];
  const graph = "[0:a]" + "anull,".repeat(10000) + "anull[out]";
  await runFfmpegWithFilterScript({
    ...params, filterComplex: graph,
    run: async (_, args) => {
      calls.push(args);
      expect(readFileSync(args[3]!, "utf8")).toBe(graph);
      if (calls.length === 1) throw new Error("Unrecognized option '/filter_complex'.");
      return { stdout: "", stderr: "" };
    },
  });
  expect(calls.map(args => args[2])).toEqual(["-/filter_complex", "-filter_complex_script"]);
  expect(calls[0]![3]).toBe(calls[1]![3]);
  expect(existsSync(calls[0]![3]!)).toBe(false);
});

it.each(["encode failed", "cancelled", "Unrecognized option 'other'"])("does not retry %s", async message => {
  const paths: string[] = [];
  await expect(runFfmpegWithFilterScript({
    ...params,
    run: async (_, args) => {
      paths.push(args[3]!);
      throw new Error(message);
    },
  })).rejects.toThrow(message);
  expect(paths).toHaveLength(1);
  expect(existsSync(paths[0]!)).toBe(false);
});

it("does not inject a second filter into a file-backed VAAPI graph", () => {
  expect(injectVaapiDeviceAndUploadArgs(
    ["-i", "in.mp4", "-/filter_complex", "graph", "-c:v", "h264_vaapi"], "h264_vaapi",
  )).not.toContain("-vf");
});

import path from "node:path";
import { runWithVideoEncoderFallback } from "./hw-encoder";
import { MediaProcessAbortedError } from "./ffmpeg-locator";

it("keeps 160 long segment and handle paths within Windows limits", async () => {
  const cwd = path.resolve("素材和空格 ".repeat(36));
  const paths = Array.from({ length: 160 }, (_, i) => path.join(cwd, "片段 " + i + ".mp4"));
  const args = paths.flatMap(file => ["-i", file]);
  expect(args.join(" ").length).toBeGreaterThan(32767);
  await runFfmpegWithFilterScript({ ...params, cwd, beforeFilterArgs: args,
    run: async (_, actual) => {
      expect(actual.join(" ").length).toBeLessThan(8000);
      expect(paths.map((_, i) => path.resolve(cwd, actual[2 * i + 1]!))).toEqual(paths);
      return { stdout: "", stderr: "" };
    } });
});

it.each([new MediaProcessAbortedError(), new Error("ENOSPC"), new Error("Permission denied")])(
  "never retries cancellation or write failures on CPU", async error => {
    let runs = 0;
    await expect(runWithVideoEncoderFallback({
      ffmpegPath: "ffmpeg", encoderId: "h264_nvenc", buildArgs: args => args,
      run: async () => { runs++; throw error; },
    })).rejects.toBe(error);
    expect(runs).toBe(1);
  });
