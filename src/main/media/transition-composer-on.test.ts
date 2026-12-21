import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AUDIO_ENC, BASE_FFMPEG, VIDEO_ENC } from "./ffmpeg-presets";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { injectVaapiDeviceAndUploadArgs } from "./hw-encoder";
import { createMediaProtocolHandler, resolveConfinedMediaPath } from "./media-protocol";
import { probeMediaCached } from "./media-probe-cache";
import {
  resolveEffectiveAudioDurationSec,
  resolveEffectiveVideoDurationSec,
} from "./stream-duration";
import { composeSegmentsWithTransitions, type SeamTransitionSpec } from "./transition-composer";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function createSyntheticSegment(
  ffmpegPath: string,
  outPath: string,
  color: string,
  freqHz: number,
  durSec: number,
): Promise<void> {
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=320x180:r=30:d=${durSec}`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${freqHz}:sample_rate=48000:duration=${durSec}`,
    ...VIDEO_ENC,
    ...AUDIO_ENC,
    outPath,
  ]);
}

describe("M2 O(N) localized transition composer, VAAPI injector, and CAS immutable protocol", () => {
  it("renders 12 segments mixing dissolve, dip_to_black, and cut in O(N) with 100% cache hit on pass 2, O(1) incremental re-render, and <60ms A/V drift", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const ffmpegPath = ff.ffmpegPath!;
    const ffprobePath = ff.ffprobePath!;

    const dir = mkdtempSync(path.join(tmpdir(), "aivora-m2-trans-on-"));
    tempDirs.push(dir);
    const scratchDir = path.join(dir, "scratch");
    const cacheDir = path.join(dir, "cache");
    mkdirSync(scratchDir, { recursive: true });

    const count = 12;
    const colors = [
      "navy",
      "darkred",
      "darkgreen",
      "teal",
      "purple",
      "maroon",
      "darkslateblue",
      "darkolivegreen",
      "indigo",
      "saddlebrown",
      "darkslategray",
      "midnightblue",
    ];
    const durs = [1.5, 1.4, 1.6, 1.5, 1.4, 1.5, 1.6, 1.4, 1.5, 1.5, 1.4, 1.6];
    const segFiles: string[] = [];
    const segKeys: string[] = [];

    for (let i = 0; i < count; i += 1) {
      const name = `seg_${String(i).padStart(2, "0")}.mp4`;
      await createSyntheticSegment(ffmpegPath, path.join(scratchDir, name), colors[i]!, 260 + i * 35, durs[i]!);
      segFiles.push(name);
      segKeys.push(`k_${i}_v1`);
    }

    const seamTransitions: Record<number, SeamTransitionSpec> = {
      0: { type: "dissolve", videoDurationSec: 0.4 },
      1: { type: "dip_to_black", videoDurationSec: 0.4, audioCrossfadeMs: 80 },
      2: { type: "cut" },
      4: { type: "dissolve", videoDurationSec: 0.5 },
      5: { type: "dissolve", videoDurationSec: 0.4 },
      7: { type: "dip_to_black", videoDurationSec: 0.5, audioCrossfadeMs: 80 },
      9: { type: "dissolve", videoDurationSec: 0.4 },
      10: { type: "dip_to_black", videoDurationSec: 0.4, audioCrossfadeMs: 80 },
    };

    // Pass 1: O(N) initial localized build
    const pass1 = await composeSegmentsWithTransitions({
      scratchDir,
      segmentFiles: segFiles,
      segmentCacheKeys: segKeys,
      segmentDurations: durs,
      seamTransitions,
      cacheDir,
    });

    // Active non-cut transitions = 7 seams; touched segments <= 11 (seg 3 has cut on both sides -> 0 re-encode!)
    expect(pass1.overlapEncodeCount).toBe(7);
    expect(pass1.bodyReencodeCount).toBeLessThanOrEqual(count);
    // Seg index 3 (between cut seam 2 and seam 3=none) is completely untouched and passed straight through!
    expect(pass1.concatFiles).toContain(path.join(scratchDir, "seg_03.mp4"));
    expect(pass1.exemptBlackIntervals.length).toBe(3);
    // Expected dissolve reduction = 0.4 + 0.5 + 0.4 + 0.4 = 1.7s
    expect(pass1.totalReductionSec).toBeCloseTo(1.7, 2);

    // Stitch via FFmpeg concat demuxer -c copy (zero extra video re-encode) and verify exact duration & A/V sync
    const concatListPath = path.join(scratchDir, "concat.txt");
    writeFileSync(
      concatListPath,
      pass1.concatFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n"),
      "utf-8",
    );
    const stitchedMp4 = path.join(dir, "stitched.mp4");
    await runMediaBinary(ffmpegPath, [
      ...BASE_FFMPEG,
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatListPath,
      "-c",
      "copy",
      stitchedMp4,
    ]);

    const stitchedProbe = await probeMediaCached(stitchedMp4, ffprobePath);
    const vDur = resolveEffectiveVideoDurationSec(stitchedProbe) ?? 0;
    const aDur = resolveEffectiveAudioDurationSec(stitchedProbe) ?? 0;
    const expectedTotal = durs.reduce((a, b) => a + b, 0) - pass1.totalReductionSec;
    expect(Math.abs(vDur - expectedTotal)).toBeLessThanOrEqual(0.12);
    expect(Math.abs(vDur - aDur)).toBeLessThanOrEqual(0.06);

    // Pass 2: identical inputs -> 0 body re-encodes, 0 overlap encodes (100% cache hit)
    const pass2 = await composeSegmentsWithTransitions({
      scratchDir,
      segmentFiles: segFiles,
      segmentCacheKeys: segKeys,
      segmentDurations: durs,
      seamTransitions,
      cacheDir,
    });
    expect(pass2.bodyReencodeCount).toBe(0);
    expect(pass2.overlapEncodeCount).toBe(0);

    // Pass 3: single shot #5 modified -> strictly O(1) incremental re-encode (1 body + 2 adjacent overlaps = 3 clips)
    const updatedKeys = [...segKeys];
    updatedKeys[5] = "k_5_v2";
    const pass3 = await composeSegmentsWithTransitions({
      scratchDir,
      segmentFiles: segFiles,
      segmentCacheKeys: updatedKeys,
      segmentDurations: durs,
      seamTransitions,
      cacheDir,
    });
    expect(pass3.bodyReencodeCount).toBe(1);
    expect(pass3.overlapEncodeCount).toBe(2);
  }, 60_000);

  it("injects Linux VA-API render device & nv12,hwupload and emits immutable Cache-Control on CAS media & filmstrips", async () => {
    const rawArgs = ["-y", "-i", "in.mp4", "-vf", "scale=1280:720", "-c:v", "h264_vaapi", "-qp", "21", "out.mp4"];
    const injected = injectVaapiDeviceAndUploadArgs(rawArgs, "h264_vaapi");
    expect(injected.indexOf("-vaapi_device")).toBeLessThan(injected.indexOf("-i"));
    expect(injected[injected.indexOf("-vf") + 1]).toBe("scale=1280:720,format=nv12,hwupload");
    expect(injectVaapiDeviceAndUploadArgs(rawArgs, "libx264")).toEqual(rawArgs);

    const projDir = mkdtempSync(path.join(tmpdir(), "aivora-m2-proto-"));
    tempDirs.push(projDir);
    mkdirSync(path.join(projDir, "assets"), { recursive: true });
    mkdirSync(path.join(projDir, "exports"), { recursive: true });
    mkdirSync(path.join(projDir, ".cache", "filmstrips"), { recursive: true });
    writeFileSync(path.join(projDir, "assets", "abc123.png"), Buffer.from([1, 2, 3, 4]));
    writeFileSync(path.join(projDir, ".cache", "filmstrips", "strip1.webp"), Buffer.from([5, 6, 7, 8]));
    writeFileSync(path.join(projDir, "exports", "ep1.mp4"), Buffer.from([9, 10, 11, 12]));

    expect(resolveConfinedMediaPath(projDir, ".cache/filmstrips/strip1.webp")).toBeTruthy();
    expect(resolveConfinedMediaPath(projDir, ".cache/other/secret.txt")).toBeNull();

    const handler = createMediaProtocolHandler((id) => (id === "proj1" ? projDir : null));
    const casRes = await handler(new Request("aivora-media://proj1/assets/abc123.png"));
    expect(casRes.status).toBe(200);
    expect(casRes.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");

    const stripRes = await handler(new Request("aivora-media://proj1/.cache/filmstrips/strip1.webp"));
    expect(stripRes.status).toBe(200);
    expect(stripRes.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");

    const expRes = await handler(new Request("aivora-media://proj1/exports/ep1.mp4"));
    expect(expRes.status).toBe(200);
    expect(expRes.headers.get("Cache-Control")).toBe("no-store");
  });
});
