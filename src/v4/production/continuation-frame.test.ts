import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runMedia, runMediaBuffer } from "../media/process";
import { frameToTick } from "../timeline";
import { extractExactFrameReference } from "./continuation";

it("holds the correct 24 fps source frame at the last two 30 fps timeline samples", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aivora-relay-"));
  const tools = { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" };
  const source = join(dir, "source.mp4");
  const timelineRate = { num: 30, den: 1 };
  try {
    // Only the final source frame (23) is white. Seeking forward at 28/30
    // would already return white, and at 29/30 would produce no image.
    await runMedia(tools.ffmpegPath, [
      "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=black:s=64x64:r=24:d=1",
      "-vf", "drawbox=color=white:t=fill:enable='eq(n,23)'", "-c:v", "libx264", source,
    ]);
    async function sample(frame: number) {
      const output = join(dir, `${frame}.png`);
      await extractExactFrameReference(source, frameToTick(frame, timelineRate), timelineRate, output, tools);
      const rgb = await runMediaBuffer(tools.ffmpegPath, [
        "-nostdin", "-v", "error", "-i", output, "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
      ]);
      return rgb[0];
    }
    expect(await sample(28)).toBeLessThan(8);
    expect(await sample(29)).toBeGreaterThan(247);
    await expect(sample(30)).rejects.toThrow("源帧越界");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
