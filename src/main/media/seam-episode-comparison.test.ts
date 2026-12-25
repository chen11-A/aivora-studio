import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { renderSeamEpisodeComparison } from "./seam-episode-comparison";

it("renders two local episode pictures with the exact same locked mix and leaves the project unchanged", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-episode-ab-")), store = new ProjectStore(path.join(root, "projects"));
  try {
    const ff = await probeFfmpegStatus(); expect(ff.available).toBe(true);
    const ws0 = store.createProject({ name: "A/B", aspectRatio: "16:9" });
    const pid = ws0.project.id, episodeId = ws0.episodes[0]!.id, first = ws0.shots[0]!;
    const second = store.createShot({ projectId: pid, episodeId, sceneId: first.sceneId });
    for (const [i, color] of ["red", "green", "blue"].entries()) {
      const file = path.join(root, `source-${i}.mp4`);
      await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=25:d=1`, "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file]);
      const shotId = i === 0 ? first.id : second.id;
      store.updateShot({ projectId: pid, shotId, durationSec: 1, trimInSec: 0, trimOutSec: 1 });
      store.importShotTakeFromPath({ projectId: pid, shotId, kind: "video", sourceFilePath: file });
    }
    const original = store.openProject(pid), target = original.shots.find((s) => s.id === second.id)!;
    const other = original.takes.find((t) => t.shotId === second.id && t.kind === "video" && t.id !== target.selectedVideoTakeId)!;
    const candidate = { ...original, shots: original.shots.map((s) => s.id === second.id ? { ...s, selectedVideoTakeId: other.id } : s) };
    const result = await renderSeamEpisodeComparison({ workspace: original, candidateWorkspace: candidate, projectDir: original.dirPath, episodeId });
    expect(result.ok, result.message).toBe(true);
    if (!result.ok) return;
    const a = path.join(original.dirPath, result.originalMediaPath!), b = path.join(original.dirPath, result.candidateMediaPath!);
    const audioHash = async (file: string) => (await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-loglevel", "error", "-i", file, "-map", "0:a:0", "-f", "md5", "-"])).stdout.trim();
    expect(await audioHash(a)).toBe(await audioHash(b));
    const selected = store.openProject(pid).shots.find((s) => s.id === second.id)!;
    expect(selected.selectedVideoTakeId).toBe(target.selectedVideoTakeId);
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
}, 120_000);
