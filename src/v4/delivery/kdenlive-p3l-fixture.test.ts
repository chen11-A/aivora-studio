import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { compileTimeline } from "../timeline";
import { exportOtioPackage, verifyOtioPackage } from "./index";

// Diagnostic branch only. Generate nonprivate synthetic frame-coded video, not
// published or user footage. Every source frame has its own binary ID.
const output = process.env.AIVORA_KDENLIVE_FIXTURE;
const T = 240000;
const sourceW = 160, sourceH = 90, outputW = 1280, outputH = 720;
function video(path: string, idBase: number, fps: number) {
  const count = fps * 3;
  const raw = Buffer.alloc(sourceW * sourceH * count);
  for (let n = 0; n < count; n++) {
    for (let y = 0; y < sourceH; y++) {
      for (let x = 0; x < sourceW; x++) {
        const cell = Math.floor(x * 8 / sourceW);
        const bit = ((idBase + n) >> cell) & 1;
        raw[n * sourceW * sourceH + y * sourceW + x] = (bit ^ Number(y >= sourceH / 2)) ? 240 : 16;
      }
    }
  }
  const p = spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "rawvideo", "-pixel_format", "gray",
    "-video_size", `${sourceW}x${sourceH}`, "-framerate", String(fps), "-i", "pipe:0", "-an",
    "-vf", `scale=${outputW}:${outputH}:flags=neighbor`, "-c:v", "libx264", "-threads", "2",
    "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-crf", "14", path], { input: raw });
  if (p.status !== 0) throw p.error ?? new Error(p.stderr.toString());
}
it.skipIf(!output)("exports the same-rate frame-identifiable Kdenlive receiver fixture", async () => {
  const files = await mkdtemp(join(tmpdir(), "aivora-native-fixture-"));
  try {
    const a = join(files, "源视频 A #.mp4");
    const b = join(files, "源视频 B #.mp4");
    video(a, 0, 30); video(b, 128, 30);
    const plan = compileTimeline({ version: 1, frameRate: { num: 30, den: 1 }, width: outputW, height: outputH,
      audioMode: "tracks", tracks: [{ id: "V1", kind: "video", clips: [
        { id: "shot1", assetId: "v1", sourceInTick: T / 2, sourceOutTick: T * 1.5, timelineStartTick: 0 },
        { id: "shot2", assetId: "v2", sourceInTick: T / 2, sourceOutTick: T * 1.5, timelineStartTick: T },
        { id: "repeat", assetId: "v1", sourceInTick: T, sourceOutTick: T * 2, timelineStartTick: T * 2 },
      ] }] });
    const result = await exportOtioPackage(plan, id => id === "v1" ? a : b, join(files, "original-package"),
      { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" }, { name: "Native receiver control", revision: 1, purpose: "production" });
    expect(result).toMatchObject({ mediaCount: 2, receivingClient: "not-tested" });
    await mkdir(output!, { recursive: true });
    const moved = join(output!, "relocated # 中文");
    // Copy across devices if needed? CI creates both paths on the same runner fs;
    // original sources and original package are removed on normal teardown.
    await rename(result.directory, moved);
    expect(await verifyOtioPackage(moved)).toMatchObject({ mediaCount: 2 });
  } finally {
    await rm(files, { recursive: true, force: true });
  }
}, 60000);
