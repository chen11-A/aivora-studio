import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findMediaPair, mediaLocations } from "./media-tool-pair";

let root: string;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "aivora-tool-pair-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function scenario() {
  const resources = path.join(root, "随包 目录");
  const fromEnv = path.join(root, "指定路径");
  mkdirSync(path.join(resources, "media"), { recursive: true });
  mkdirSync(fromEnv);
  const paths = { winRelease: true, resources, searchPath: "", ffmpeg: path.join(fromEnv, "custom-ffmpeg") };
  const locations = mediaLocations(paths);
  const bundled = locations[0]!, custom = locations[1]!;
  const readVersion = vi.fn(async (file: string) => readFileSync(file, "utf8"));
  return { paths, locations, bundled, custom, readVersion };
}

it("prefers bundled tools in Windows packages, retaining development overrides", async () => {
  const { paths, locations, bundled, custom, readVersion } = scenario();
  for (const pair of locations) {
    writeFileSync(pair.ffmpeg, "ffmpeg version 7.1-full\r\nconfiguration:");
    writeFileSync(pair.ffprobe, "ffprobe version 7.1-full");
  }
  expect(bundled.source).toBe("应用资源");
  expect(mediaLocations({ ...paths, winRelease: false })[0]).toEqual(custom);
  expect(locations.map(p => p.source)).toEqual(["应用资源", "指定路径"]);
  const result = await findMediaPair(locations, readVersion);
  expect(result.status).toMatchObject({ available: true, ffmpegPath: bundled.ffmpeg, ffprobePath: bundled.ffprobe });
  await findMediaPair(locations, readVersion, result);
  expect(readVersion).toHaveBeenCalledTimes(2);
  writeFileSync(bundled.ffprobe, "ffprobe version 6");
  const fallback = await findMediaPair(locations, readVersion, result);
  expect(fallback.status).toMatchObject({ available: true, ffmpegPath: custom.ffmpeg, ffprobePath: custom.ffprobe });
  expect(fallback.status.message).toContain("版本不一致");
  writeFileSync(bundled.ffprobe, "ffprobe version 7.1-full");
  expect((await findMediaPair(locations, readVersion, fallback)).status.ffmpegPath).toBe(bundled.ffmpeg);
});

it("rejects mismatched identities and never combines singletons, even after a cached success", async () => {
  const { locations, bundled, custom, readVersion } = scenario();
  writeFileSync(bundled.ffmpeg, "ffmpeg version 7");
  writeFileSync(bundled.ffprobe, "ffprobe version 7");
  const usable = await findMediaPair(locations, readVersion);
  unlinkSync(bundled.ffprobe);
  writeFileSync(custom.ffprobe, "ffprobe version 7");
  const broken = await findMediaPair(locations, readVersion, usable);
  expect(broken.status).toMatchObject({ available: false, ffmpegPath: null, ffprobePath: null });
  expect(broken.status.message).toContain("重新检测");
  writeFileSync(bundled.ffprobe, "ffmpeg version 7");
  expect((await findMediaPair(locations, readVersion)).status.available).toBe(false);
  writeFileSync(custom.ffmpeg, "ffmpeg version 7");
  expect((await findMediaPair(locations, readVersion)).status.ffprobePath).toBe(custom.ffprobe);
});

it("resolves a PATH pair to stable absolute paths and ignores relative and empty entries", () => {
  const searchPath = ["", ".", "relative", `"${root}"`, root].join(path.delimiter);
  const paths = mediaLocations({ winRelease: true, searchPath });
  expect(paths).toHaveLength(1);
  expect(path.dirname(paths[0]!.ffmpeg)).toBe(root);
  expect(path.dirname(paths[0]!.ffprobe)).toBe(root);
});
