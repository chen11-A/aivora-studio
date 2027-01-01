import { expect, it, vi } from "vitest";
import { runMediaBuffer } from "../media/process";
import { bandBytes, bandWidth } from "./letter-motion-edge";
import { measureTrialOutput, type TrialWindow } from "./letter-output";

vi.mock("../media/process", () => ({ LOCAL_INPUT_OPTIONS: [], runMediaBuffer: vi.fn() }));

const tools = { ffmpegPath: "local-ffmpeg", ffprobePath: "local-ffprobe" };
const window: TrialWindow = {
  first: 2940, total: 5400, rate: { num: 30, den: 1 },
  mapping: {
    clipId: "letter", first: 0, last: 119, sourceStart: 71, sourceStable: 102,
    touch: {source: 12, output: 11}, outputStart: 99, outputStable: 120, outputFrames: 150,
  },
};

it("reports an encoded edge that moved two frames later than both planned anchors", async () => {
  const frames = Buffer.alloc(bandBytes * 150, 20);
  for (let frame = 0; frame < 150; frame++) {
    const left = 244 - 8 * Math.max(0, Math.min(22, frame - 100));
    for (let row = frame * bandBytes; row < (frame + 1) * bandBytes; row += bandWidth)
      frames.fill(220, row + left, row + bandWidth);
  }
  vi.mocked(runMediaBuffer).mockResolvedValueOnce(frames);
  await expect(measureTrialOutput("trial.mp4", window, tools)).resolves.toMatchObject({
    status: "measured", start: 101, stable: 122, holdFrames: 28,
  });
  expect(runMediaBuffer).toHaveBeenCalledWith(tools.ffmpegPath, expect.arrayContaining([
    "-ss", "97.991667", "-i", "trial.mp4", "-frames:v", "150",
  ]), expect.anything(), frames.length);
});

it("does not infer actual motion from the plan when decoding cannot prove the full interval", async () => {
  const decode = vi.mocked(runMediaBuffer);
  decode.mockClear();
  const invalid = {...window, first: window.total - 149};
  await expect(measureTrialOutput("trial.mp4", invalid, tools)).resolves.toMatchObject({status:"unknown"});
  expect(decode).not.toHaveBeenCalled();
  decode.mockResolvedValueOnce(Buffer.alloc(bandBytes * 149))
    .mockResolvedValueOnce(Buffer.alloc(bandBytes * 150))
    .mockRejectedValueOnce(new Error("decoder unavailable"));
  for (let i = 0; i < 3; i++)
    await expect(measureTrialOutput("trial.mp4", window, tools)).resolves.toMatchObject({status:"unknown"});
});
