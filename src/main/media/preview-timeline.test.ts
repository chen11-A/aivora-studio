import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { previewSegmentPosition } from "../../shared/preview-timeline";
import { ProjectStore } from "../storage/project-store";
import { BASE_FFMPEG } from "./export-segment";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { getEpisodePreviewTimeline } from "./preview-timeline";

const roots: string[] = [];
const stores: ProjectStore[] = [];
afterEach(() => {
  stores.splice(0).forEach((s) => s.closeAll());
  roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true }));
});

describe("finalized Editor preview windows", () => {
  it.each(["first-speech", "dissolve"])("matches formal MP4 and downstream source positions: %s", async (kind) => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const root = mkdtempSync(path.join(tmpdir(), "aivora-preview-")); roots.push(root);
    const store = new ProjectStore(path.join(root, "projects")); stores.push(store);
    const ws0 = store.createProject({ name: kind, aspectRatio: "16:9" });
    const pid = ws0.project.id; const episodeId = ws0.episodes[0]!.id;
    const first = ws0.shots[0]!;
    const second = store.createShot({ projectId: pid, episodeId, sceneId: first.sceneId });
    const duration = kind === "dissolve" ? 6 : 5;
    for (const [index, shot] of [first, second].entries()) {
      const video = path.join(root, `slate-${index}.mp4`);
      await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG,
        "-f", "lavfi", "-i", `testsrc2=size=640x360:rate=30:duration=${duration}`,
        "-f", "lavfi", "-i", `sine=frequency=${index ? 660 : 220}:sample_rate=48000:duration=${duration}`,
        "-vf", `hue=h=${index * 90}`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", video]);
      store.updateShot({ projectId: pid, shotId: shot.id, durationSec: duration, trimInSec: 0, trimOutSec: duration,
        subtitle: index ? "第二镜字幕" : "", dialogue: kind === "first-speech" && !index ? "测试配音" : "",
        speaker: "旁白", seamTransitionType: kind === "dissolve" && !index ? "dissolve" : "cut", seamTransitionSec: 0.6 });
      store.importShotTakeFromPath({ projectId: pid, shotId: shot.id, kind: "video", sourceFilePath: video });
    }
    if (kind === "first-speech") {
      const wav = path.join(root, "speech.wav");
      await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG, "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=7", "-c:a", "pcm_s16le", wav]);
      store.importShotTakeFromPath({ projectId: pid, shotId: first.id, kind: "speech", sourceFilePath: wav });
    }
    const workspace = store.openProject(pid);
    const res = await getEpisodePreviewTimeline({ workspace, episodeId, ffprobePath: ff.ffprobePath! });
    expect(res.ok).toBe(true); if (!res.ok) return;
    const timeline = JSON.parse(JSON.stringify(res.timeline)) as typeof res.timeline;
    const [a, b] = timeline.windows;
    expect(timeline.totalDurationSec).toBeCloseTo(kind === "dissolve" ? 11.4 : 12.12, 3);
    expect(b!.startSec).toBeCloseTo(kind === "dissolve" ? 5.4 : 7.12, 3);
    expect(timeline.cues[0]!.startSec).toBe(b!.startSec);
    if (kind === "dissolve") {
      expect(a!.outgoingTransition).toEqual({ type: "dissolve", durationSec: 0.6, overlapReductionSec: 0.6, audioCrossfadeMs: 600 });
      expect(previewSegmentPosition(b!, 6).sourceVideoTimeSec).toBeCloseTo(0.6, 3);
    } else {
      expect(previewSegmentPosition(a!, 6.5)).toMatchObject({ inFreezeTail: true, sourceVideoTimeSec: 5 });
      expect(previewSegmentPosition(b!, 7.12).sourceVideoTimeSec).toBe(0);
    }
    const outputPath = path.join(root, "formal.mp4");
    const mp4 = await exportEpisodeToMp4({ workspace, projectDir: workspace.dirPath, episodeId, outputPath, exportMode: "formal", runQc: false });
    expect(mp4.ok, mp4.message).toBe(true);
    const { stdout } = await runMediaBinary(ff.ffprobePath!, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", outputPath]);
    expect(Math.abs(Number(stdout.trim()) - timeline.totalDurationSec)).toBeLessThan(0.1);
    // Optional synthetic fixture for the real Electron renderer/IPC automation; never user projects.
    const artifactRoot = process.env.AIVORA_PREVIEW_TEST_ARTIFACTS;
    if (artifactRoot) {
      store.closeAll(); mkdirSync(artifactRoot, { recursive: true });
      cpSync(root, path.join(artifactRoot, kind), { recursive: true });
      writeFileSync(path.join(artifactRoot, `${kind}.json`), JSON.stringify({ projectId: pid, episodeId, timeline, mp4DurationSec: Number(stdout.trim()) }, null, 2));
    }
    if (kind === "first-speech") {
      store.updateShot({ projectId: pid, shotId: first.id, speechOffsetSec: 1, speechTrimEndSec: 4 });
      const trimmed = await getEpisodePreviewTimeline({ workspace: store.openProject(pid), episodeId, ffprobePath: ff.ffprobePath! });
      expect(trimmed.ok).toBe(true);
      if (trimmed.ok) {
        expect(trimmed.timeline.totalDurationSec).toBe(10);
        expect(trimmed.timeline.windows[0]).toMatchObject({ speechOffsetSec: 1, spokenDurationSec: 3, freezeTailSec: 0 });
        expect(trimmed.timeline.windows[1]!.startSec).toBe(5);
      }
    }
  }, 120_000);
});
