import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { recordEpisodeReviewSignOff } from "./delivery-journal";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";

it.skipIf(!process.env.AIVORA_FLOW_AUDIO_FIXTURE)("keeps decoded audio timestamps contiguous for the supplied 24fps clip", async () => {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffprobePath) throw new Error("FFprobe required");
  const base = mkdtempSync(path.join(tmpdir(), "aivora-flow-pts-"));
  const store = new ProjectStore(path.join(base, "projects"));
  try {
    const ws = store.createProject({ name: "音画 PTS", aspectRatio: "9:16" });
    const projectId = ws.project.id, shotId = ws.shots[0]!.id, episodeId = ws.episodes[0]!.id;
    const media = process.env.AIVORA_FLOW_AUDIO_FIXTURE!;
    const info = await runMediaBinary(ff.ffprobePath, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration", "-of", "default=noprint_wrappers=1:nokey=1", media]);
    const durationSec = Number(info.stdout.trim());
    store.updateShot({ projectId, shotId, durationSec, trimOutSec: durationSec, audioMode: "auto" });
    store.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: media, durationSec });
    const current = store.openProject(projectId);
    store.withProjectDb(projectId, (db) => recordEpisodeReviewSignOff(db, episodeId, computeEpisodeExportSnapshotDigest(current, episodeId)));
    const cacheEvents: boolean[] = [];
    for (const [index, mode] of (["preview", "preview", "formal", "formal"] as const).entries()) {
      const output = path.join(base, `${mode}-${index}.mp4`);
      const result = await exportEpisodeToMp4({ workspace: current, projects: store, projectDir: current.dirPath, episodeId, outputPath: output, exportMode: mode, onSegmentCacheResult: (event) => cacheEvents.push(event.cached) });
      expect(result.ok, result.message).toBe(true);
      const probe = await runMediaBinary(ff.ffprobePath, ["-v", "error", "-select_streams", "a:0", "-show_entries", "frame=pts,nb_samples", "-of", "json", output]);
      const frames = (JSON.parse(probe.stdout) as { frames: Array<{ pts: number; nb_samples: number }> }).frames;
      expect(frames.length).toBeGreaterThan(1);
      for (let i = 1; i < frames.length; i++) expect(frames[i]!.pts - frames[i - 1]!.pts - frames[i - 1]!.nb_samples).toBe(0);
    }
    expect(cacheEvents).toEqual([false, true, true, true]);
  } finally { store.closeAll(); rmSync(base, { recursive: true, force: true }); }
}, 120_000);
