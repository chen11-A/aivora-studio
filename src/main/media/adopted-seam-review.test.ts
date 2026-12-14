import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { auditEpisodeSeamsContinuity, buildSeamVisualReviewUpdate } from "../../shared/seam-continuity-audit";
import { ProjectStore } from "../storage/project-store";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { renderShotSeamPreview } from "./seam-preview";

it("取采用的前尾和后首，裁掉的红色片段和未采用版本不能做看片证据", async (t) => {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) return t.skip("需要 FFmpeg 与 ffprobe");
  const root = mkdtempSync(path.join(tmpdir(), "接缝 测试-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "实片核对", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const episodeId = ws.episodes[0]!.id;
    const first = ws.shots[0]!;
    const second = store.createShot({ projectId, episodeId, sceneId: first.sceneId });
    for (const [shot, left, right, start] of [[first, "blue", "red", 0], [second, "red", "lime", 1]] as const) {
      const sourceFilePath = path.join(root, shot.id + ".mp4");
      await runMediaBinary(ff.ffmpegPath, ["-v", "error", ...[left, right].flatMap((color) =>
        ["-f", "lavfi", "-i", `color=${color}:s=160x90:r=30:d=1`]),
        "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0", "-c:v", "libx264", "-threads", "1", sourceFilePath]);
      store.importShotTakeFromPath({ projectId, shotId: shot.id, kind: "video", sourceFilePath, durationSec: 2 });
      store.updateShot({ projectId, shotId: shot.id, durationSec: 2, trimInSec: start, trimOutSec: start + 1 });
    }
    const workspace = store.openProject(projectId);
    const seam = auditEpisodeSeamsContinuity(workspace, episodeId).seams[0]!;
    const params = { workspace, episodeId, projectDir: workspace.dirPath, shotId: first.id };
    const preview = await renderShotSeamPreview(params);
    expect(preview.ok, preview.message).toBe(true);
    expect(preview.reviewDigest).toBe(seam.evidence!.digest);
    expect((await renderShotSeamPreview(params)).reviewDigest).toBe(preview.reviewDigest);
    for (const [time, dominant] of [["0.8", 2], ["1.2", 1]] as const) {
      const rgb = path.join(root, time + ".rgb");
      await runMediaBinary(ff.ffmpegPath, ["-v", "error", "-i", path.join(workspace.dirPath, preview.mediaPath!),
        "-ss", time, "-vf", "scale=1:1,format=rgb24", "-frames:v", "1", "-f", "rawvideo", rgb]);
      const pixel = readFileSync(rgb);
      expect(pixel[dominant]).toBeGreaterThan(175);
      expect(pixel[0]).toBeLessThan(60);
    }
    const proof = { digest: preview.reviewDigest!, picture: true, action: true };
    expect(buildSeamVisualReviewUpdate(workspace, seam, "verified", proof)).not.toBeNull();
    const unselected = { ...workspace, shots: workspace.shots.map((s) => ({ ...s, selectedVideoTakeId: null })) };
    expect(buildSeamVisualReviewUpdate(unselected, seam, "verified", proof)).toBeNull();
    const fallback = await renderShotSeamPreview({ ...params, workspace: unselected });
    expect(fallback.ok).toBe(true);
    expect(fallback.reviewDigest).toBeUndefined();
  } finally {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
