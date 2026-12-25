import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { findSilentDialogueWindows } from "./final-dialogue-audio";

it("detects even short fully silent dialogue in the decoded final track without blocking a silent non-dialogue shot", async () => {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) throw new Error("FFmpeg required");
  const base = mkdtempSync(path.join(tmpdir(), "aivora-final-dialogue-"));
  try {
    const file = path.join(base, "audio.wav");
    await runMediaBinary(ff.ffmpegPath, ["-nostdin", "-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=1", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1", "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1[a]", "-map", "[a]", file]);
    const silent = await findSilentDialogueWindows({ ffmpegPath: ff.ffmpegPath, mediaPath: file, durationSec: 2, windows: [
      { shotId: "silent-dialogue", startSec: 0, endSec: 0.8 },
      { shotId: "sounding-dialogue", startSec: 1.1, endSec: 1.9 },
    ] });
    expect(silent).toEqual(["silent-dialogue"]);
    expect(await findSilentDialogueWindows({ ffmpegPath: ff.ffmpegPath, mediaPath: file, durationSec: 2, windows: [] })).toEqual([]);
  } finally { rmSync(base, { recursive: true, force: true }); }
}, 30_000);
