import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { probeFfmpegStatus } from "./ffmpeg-locator";
import { probeHardwareEncoders } from "./hw-encoder";

it("reports the actual probe failure reason when hardware encoding is unavailable", async () => {
  const ff = await probeFfmpegStatus();
  expect(ff.available).toBe(true);
  const result = await probeHardwareEncoders(ff.ffmpegPath!, true);
  if (process.env.AIVORA_ENCODER_PROBE_OUTPUT) writeFileSync(process.env.AIVORA_ENCODER_PROBE_OUTPUT, JSON.stringify(result, null, 2));
  expect(result.availableEncoders).toContain("libx264");
  for (const [encoder, reason] of Object.entries(result.unavailableReasons ?? {})) {
    expect(result.availableEncoders).not.toContain(encoder);
    expect(reason.length).toBeGreaterThan(0);
  }
}, 30000);
