import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { probeFfmpegStatus, runMediaBinary, runMediaBinaryBuffer } from "./ffmpeg-locator";
import { renderShotSeamPreview } from "./seam-preview";

it("纯定格尾部保持两秒，普通预览、测量及缓存都核对素材和已看的试片", async (t) => {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) return t.skip("需要 FFmpeg 与 ffprobe");
  const root = mkdtempSync(path.join(tmpdir(), "seam-source-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "定格尾部", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const episodeId = ws.episodes[0]!.id;
    const first = ws.shots[0]!;
    const second = store.createShot({ projectId, episodeId, sceneId: first.sceneId });
    for (const [shot, color, freezeTailSec] of [[first, "blue", 2], [second, "lime", 0]] as const) {
      const sourceFilePath = path.join(root, shot.id + ".mp4");
      await runMediaBinary(ff.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i",
        `color=${color}:s=160x90:r=30:d=4`, "-c:v", "libx264", "-threads", "1", sourceFilePath]);
      store.importShotTakeFromPath({ projectId, shotId: shot.id, kind: "video", sourceFilePath, durationSec: 4 });
      store.updateShot({ projectId, shotId: shot.id, durationSec: 4, trimOutSec: 4, freezeTailSec, seamTransitionType: "cut" });
    }
    const workspace = store.openProject(projectId);
    const params = { workspace, episodeId, projectDir: workspace.dirPath, shotId: first.id };
    const preview = await renderShotSeamPreview(params);
    expect(preview.ok, preview.message).toBe(true);
    expect(preview.reviewDigest).toBeTruthy();
    const measured = await renderShotSeamPreview({ ...params, measure: true });
    expect(measured.mediaPath).toBe(preview.mediaPath);
    expect(measured.probe?.clock.centerSec).toBe(2);
    expect(Math.abs((measured.probe?.duration ?? 0) - 4)).toBeLessThan(.08);
    expect(measured.probe?.frames).toHaveLength(4);
    expect(measured.probe!.frames[1]!.rgb[2]).toBeGreaterThan(175);
    expect(measured.probe!.frames[2]!.rgb[1]).toBeGreaterThan(175);

    // Same path and duration, different output. The viewer must be asked to watch the new file.
    const other = path.join(root, second.id + ".mp4");
    copyFileSync(other, path.join(workspace.dirPath, preview.mediaPath!));
    const rebuilt = await renderShotSeamPreview(params);
    expect(rebuilt.ok).toBe(true);
    expect(rebuilt.mediaPath).not.toBe(preview.mediaPath);
    expect(rebuilt.reviewDigest).toBe(preview.reviewDigest);

    const missing = { ...workspace, takes: workspace.takes.map(take =>
      take.shotId === first.id ? { ...take, mediaSha256: null } : take) };
    const ordinary = await renderShotSeamPreview({ ...params, workspace: missing });
    expect(ordinary.ok).toBe(true);
    expect(ordinary.reviewDigest).toBeUndefined();
    expect(ordinary.message).toContain("普通预览");

    const selected = workspace.takes.find(take => take.shotId === first.id && take.kind === "video")!;
    copyFileSync(other, path.join(workspace.dirPath, selected.mediaPath));
    const changed = await renderShotSeamPreview(params);
    expect(changed.ok).toBe(true);
    expect(changed.mediaPath).not.toBe(rebuilt.mediaPath);
    expect(changed.reviewDigest).toBeUndefined();
    expect((await renderShotSeamPreview({ ...params, measure: true })).ok).toBe(false);
  } finally {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);

it("静帧缓推以各自完整六秒计算，前镜保留末段，后镜保留开头", async (t) => {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) return t.skip("需要 FFmpeg 与 ffprobe");
  const root = mkdtempSync(path.join(tmpdir(), "seam-pan-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "缓推窗口", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const episodeId = ws.episodes[0]!.id;
    const first = ws.shots[0]!;
    const second = store.createShot({ projectId, episodeId, sceneId: first.sceneId });
    const sourceFilePath = path.join(root, "marker.png");
    // Leftmost 3.125% is white. It leaves the frame after the middle of the push.
    await runMediaBinary(ff.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i",
      "color=black:s=320x180,drawbox=x=0:y=0:w=10:h=180:color=white:t=fill", "-frames:v", "1", sourceFilePath]);
    for (const shot of [first, second]) {
      store.importShotTakeFromPath({ projectId, shotId: shot.id, kind: "image", sourceFilePath });
      store.updateShot({ projectId, shotId: shot.id, durationSec: 6, trimOutSec: 6, cameraMove: "缓推", seamTransitionType: "cut" });
    }
    const workspace = store.openProject(projectId);
    const preview = await renderShotSeamPreview({ workspace, episodeId, projectDir: workspace.dirPath, shotId: first.id });
    expect(preview.ok, preview.message).toBe(true);
    expect(preview.reviewDigest).toBeUndefined();
    for (const [time, visible] of [["0.2", false], ["3.5", true]] as const) {
      const { stdout } = await runMediaBinaryBuffer(ff.ffmpegPath, ["-v", "error", "-i",
        path.join(workspace.dirPath, preview.mediaPath!), "-ss", time,
        "-vf", "crop=8:8:4:100,scale=1:1", "-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "pipe:1"]);
      expect(stdout.length).toBe(1);
      expect(stdout[0]! > 128).toBe(visible);
    }
  } finally {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);
