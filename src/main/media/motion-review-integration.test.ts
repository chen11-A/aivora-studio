import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { motionReviewBasis } from "../../shared/motion-review";
import { ProjectStore } from "../storage/project-store";
import { approveMotionReview } from "../storage/motion-review-store";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { preflightEpisodeExport } from "./export-preflight";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { exportStandardFinishingPack } from "./finishing-pack";
import { extractSeamReferenceMedia } from "./seam-reference-media";

it("preserves video motion unless a dynamic overlay is separately reviewed, and invalidates review on change", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-motion-review-")), store = new ProjectStore(path.join(root, "projects"));
  try {
    const ff = await probeFfmpegStatus(); expect(ff.ffmpegPath).toBeTruthy();
    const video = path.join(root, "moving.mp4");
    await runMediaBinary(ff.ffmpegPath!, ["-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=2", "-vf", "zoompan=z='1+0.1*on/59':d=1:s=320x180:fps=30", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", video]);
    const initial = store.createProject({ name: "运动确认", aspectRatio: "16:9" }), projectId = initial.project.id, episodeId = initial.episodes[0]!.id, shotId = initial.shots[0]!.id;
    store.updateShot({ projectId, shotId, durationSec: 2, trimInSec: 0, trimOutSec: 2, cameraMove: "缓推" });
    let ws = store.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: video, durationSec: 2 });
    const render = (name: string, mode: "preview" | "formal" = "preview") => exportEpisodeToMp4({ workspace: ws, projectDir: ws.dirPath, episodeId, outputPath: path.join(root, name), exportMode: mode, runQc: false, requireHumanSignOff: false });
    expect((await render("source.mp4")).ok).toBe(true); // Video path does not add still-image cameraMove.
    store.updateShot({ projectId, shotId, cameraMove: "固定" }); ws = store.openProject(projectId);
    expect((await render("source-fixed.mp4")).ok).toBe(true);
    const decodedVideo = async (name: string) => (await runMediaBinary(ff.ffmpegPath!, ["-v", "error", "-i", path.join(root, name), "-map", "0:v:0", "-f", "md5", "-"])).stdout.trim();
    expect(await decodedVideo("source.mp4")).toBe(await decodedVideo("source-fixed.mp4"));
    store.updateShot({ projectId, shotId, reframe: { zoom: 1.1, panX: 0, panY: 0 } }); ws = store.openProject(projectId);
    expect((await render("fixed-crop.mp4")).ok).toBe(true); // Fixed crop is not dynamic movement.
    store.updateShot({ projectId, shotId, impactFx: "shake_light" }); ws = store.openProject(projectId);
    expect((await preflightEpisodeExport({ workspace: ws, projectDir: ws.dirPath, episodeId })).blockingIssues.join(" ")).toContain("叠加");
    expect((await render("blocked.mp4")).ok).toBe(false);
    await expect(exportStandardFinishingPack({ workspace: ws, projectDir: ws.dirPath, episodeId, targetDir: path.join(root, "pack") })).rejects.toThrow(/叠加/);
    const shot = ws.shots.find(s => s.id === shotId)!, take = ws.takes.find(t => t.id === shot.selectedVideoTakeId)!;
    await expect(extractSeamReferenceMedia({ workspace: ws, previous: { shot, take }, includePrevTailFrame: true, includeNextHeadFrame: false, includeTailClip: false, maxClipSec: 1 })).rejects.toThrow(/叠加/);
    const basis = motionReviewBasis(shot, take);
    ws = approveMotionReview(store, { projectId, shotId, expectedBasis: basis, sourceMotion: "moving", primary: "source", overlayApproved: true });
    expect(ws.motionReviews?.[shotId]).toMatchObject({ sourceMotion: "moving", primary: "source", overlayApproved: true });
    expect((await render("approved.mp4")).ok).toBe(true);
    expect((await render("approved-formal.mp4", "formal")).ok).toBe(true);
    store.closeAll(); ws = store.openProject(projectId); expect(ws.motionReviews?.[shotId]?.basis).toBe(basis);
    const importedFile = path.join(ws.dirPath, take.mediaPath), originalBytes = readFileSync(importedFile);
    const modified = Buffer.from(originalBytes); modified[modified.length - 1] = modified[modified.length - 1]! ^ 1;
    writeFileSync(importedFile, modified);
    expect((await preflightEpisodeExport({ workspace: ws, projectDir: ws.dirPath, episodeId })).blockingIssues.join(" ")).toContain("视频文件发生变化");
    expect((await render("changed-file.mp4")).ok).toBe(false);
    writeFileSync(importedFile, originalBytes);
    expect((await preflightEpisodeExport({ workspace: ws, projectDir: ws.dirPath, episodeId })).blockingIssues.join(" ")).not.toContain("视频文件发生变化");
    store.updateShot({ projectId, shotId, trimOutSec: 1.5 }); ws = store.openProject(projectId);
    expect((await render("stale.mp4")).ok).toBe(false);
    const still = path.join(root, "still.png");
    await runMediaBinary(ff.ffmpegPath!, ["-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=1:duration=1", "-frames:v", "1", still]);
    store.updateShot({ projectId, shotId, trimInSec: 0, trimOutSec: 2, durationSec: 2, impactFx: "none", reframe: null, cameraMove: "固定" });
    store.importShotTakeFromPath({ projectId, shotId, kind: "image", sourceFilePath: still });
    store.updateShot({ projectId, shotId, selectedVideoTakeId: null }); ws = store.openProject(projectId);
    expect((await render("still-fixed.mp4")).ok).toBe(true);
    store.updateShot({ projectId, shotId, cameraMove: "缓推" }); ws = store.openProject(projectId);
    expect((await render("still-push.mp4")).ok).toBe(true);
    expect(await decodedVideo("still-fixed.mp4")).not.toBe(await decodedVideo("still-push.mp4"));
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
}, 90_000);
