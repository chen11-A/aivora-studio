import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { probeFileDurationSec } from "./motion-filters";
import { assembleSpeechTurns } from "./speech-turn-assembly";

it("concatenates two actual audio files in order and records decoded cue times", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-turn-assembly-"));
  try {
    mkdirSync(path.join(root, "assets"));
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath).toBeTruthy();
    for (const [index, duration] of [0.4, 0.7].entries()) {
      await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", `sine=frequency=${400 + index * 200}:duration=${duration}`, "-c:a", "pcm_s16le", path.join(root, "assets", `${index}.wav`)]);
    }
    const output = await assembleSpeechTurns(root, [0, 1].map((index) => ({
      turn: { id: `t${index}`, speakerAssetId: `a${index}`, speaker: `s${index}`, text: "台词", voiceId: "voice", emotionTag: "", isOffScreen: false },
      mediaPath: `assets/${index}.wav`, mediaSha256: "unused",
    })));
    expect(output.cues[0]!.startSec).toBe(0);
    expect(output.cues[0]!.endSec).toBeCloseTo(0.4, 2);
    expect(output.cues[1]!.startSec).toBeCloseTo(0.4, 2);
    expect(output.cues[1]!.endSec).toBeCloseTo(1.1, 2);
    expect(await probeFileDurationSec(path.join(root, output.mediaPath), "speech")).toBeCloseTo(1.1, 2);
    const overlap = await assembleSpeechTurns(root, [0, 1].map((index) => ({
      turn: { id: `t${index}`, speakerAssetId: `a${index}`, speaker: `s${index}`, text: "台词", voiceId: "voice", emotionTag: "", isOffScreen: false, ...(index === 1 ? { offsetSec: 0.2, trimEndSec: 0.5 } : {}) },
      mediaPath: `assets/${index}.wav`, mediaSha256: "unused",
    })));
    expect(overlap.cues[1]!.startSec).toBeCloseTo(0.2, 2);
    expect(overlap.cues[1]!.endSec).toBeCloseTo(0.7, 2);
    expect(await probeFileDurationSec(path.join(root, overlap.mediaPath), "speech")).toBeCloseTo(0.7, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
