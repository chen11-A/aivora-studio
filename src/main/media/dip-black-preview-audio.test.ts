import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { previewDipAudioGain } from "../../shared/preview-timeline";
import { ProjectStore } from "../storage/project-store";
import { buildFinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { serializePreviewTimeline } from "./preview-timeline";
import { BASE_FFMPEG } from "./ffmpeg-presets";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { renderLocalizedSeamTransition } from "./transition-composer";

const roots: string[] = [];
const stores: ProjectStore[] = [];
afterEach(() => {
  stores.splice(0).forEach((store) => store.closeAll());
  roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true }));
});

function rmsAt(pcm: Buffer, centerSec: number): number {
  const center = Math.round(centerSec * 48000);
  // Four complete 1kHz cycles: avoid phase-dependent RMS and resolve the 80ms envelope.
  const half = 96;
  let sum = 0;
  for (let i = center - half; i < center + half; i += 1) sum += pcm.readFloatLE(i * 4) ** 2;
  return Math.sqrt(sum / (2 * half));
}

describe("dip-to-black preview audio vs real MP4", () => {
  it.each([undefined, 100])("measures both sides of the seam with audioCrossfadeMs=%s", async (audioCrossfadeMs) => {
    const ff = await probeFfmpegStatus(); expect(ff.available).toBe(true);
    const root = mkdtempSync(path.join(tmpdir(), "aivora-dip-audio-")); roots.push(root);
    const inputs = [path.join(root, "a.mp4"), path.join(root, "b.mp4")];
    for (const input of inputs) {
      await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG,
        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=2",
        "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000:duration=2",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-ac", "2", "-c:a", "alac", input]);
    }
    const rendered = await renderLocalizedSeamTransition({
      prevSegPath: inputs[0]!, nextSegPath: inputs[1]!, prevSegKey: "a", nextSegKey: "b", cacheDir: path.join(root, "cache"),
      spec: { type: "dip_to_black", videoDurationSec: 0.6, audioCrossfadeMs },
    });
    const store = new ProjectStore(path.join(root, "projects")); stores.push(store);
    const initial = store.createProject({ name: "dip-audio-synthetic", aspectRatio: "16:9" });
    const episodeId = initial.episodes[0]!.id;
    const second = store.createShot({ projectId: initial.project.id, episodeId, sceneId: initial.shots[0]!.sceneId });
    for (const shot of [initial.shots[0]!, second]) store.updateShot({ projectId: initial.project.id, shotId: shot.id, durationSec: 2, trimInSec: 0, trimOutSec: 2 });
    const workspace = store.openProject(initial.project.id);
    const plan = await buildFinalizedEpisodeTimelinePlan({ workspace, projectDir: workspace.dirPath, episodeId, ffprobePath: ff.ffprobePath!,
      seamTransitions: { 0: { type: "dip_to_black", videoDurationSec: 0.6, audioCrossfadeMs } } });
    const timeline = JSON.parse(JSON.stringify(serializePreviewTimeline(workspace, plan))) as ReturnType<typeof serializePreviewTimeline>;
    expect(timeline.windows[0]!.outgoingTransition).toMatchObject({ type: "dip_to_black", audioCrossfadeMs: audioCrossfadeMs ?? 80 });
    expect(timeline.totalDurationSec).toBe(4);
    expect(timeline.windows[1]!.startSec).toBe(2);
    const pcmFile = path.join(root, "decoded.f32");
    await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG, "-i", rendered.outputPath, "-vn", "-ar", "48000", "-ac", "1", "-f", "f32le", pcmFile]);
    const pcm = readFileSync(pcmFile);
    const fadeMs = audioCrossfadeMs ?? 80;
    expect(rendered.audioCrossfadeMs).toBe(fadeMs);
    const samples = [-120, -90, -75, -60, -50, -40, -25, -20, -10, -5, 0, 5, 10, 20, 25, 40, 50, 60, 75, 90, 120].map((offsetMs) => {
      const baseline = rmsAt(pcm, offsetMs < 0 ? 1.8 : 2.2);
      return { offsetMs, decodedGain: rmsAt(pcm, 2 + offsetMs / 1000) / baseline, expectedGain: Math.min(1, Math.abs(offsetMs) / fadeMs), preFixPreviewGain: 1, previewGain: previewDipAudioGain(timeline.windows, offsetMs < 0 ? 0 : 1, 2 + offsetMs / 1000) };
    });
    for (const sample of samples) {
      expect(sample.previewGain).toBeCloseTo(sample.expectedGain, 8);
      // The 4ms RMS window and AAC ringing make the exact seam nonzero; no master processing is applied.
      expect(Math.abs(sample.decodedGain - sample.previewGain), JSON.stringify(sample)).toBeLessThan(0.05);
    }
    const artifacts = process.env.AIVORA_DIP_AUDIO_EVIDENCE;
    if (artifacts) {
      mkdirSync(artifacts, { recursive: true });
      writeFileSync(path.join(artifacts, `dip-${fadeMs}ms.json`), JSON.stringify({ fadeMs, videoDurationSec: 0.6, seamSec: 2, samples }, null, 2));
      cpSync(rendered.outputPath, path.join(artifacts, `dip-${fadeMs}ms.mp4`));
    }
  }, 60_000);
});
