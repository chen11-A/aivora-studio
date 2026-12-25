import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { makeTimedVisualReview, pendingTimedVisualReviews } from "../../shared/timed-visual-review";
import { ProjectStore } from "../storage/project-store";
import { timedVisualIntegrityIssues } from "./timed-visual-integrity";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { preflightEpisodeExport } from "./export-preflight";
import { exportStandardFinishingPack } from "./finishing-pack";
import { exportJianyingDraftBundle } from "./jianying-exporter";

it("persists individual reviews and blocks changed versions and changed bytes in all delivery paths", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-timed-review-"));
  const projects = new ProjectStore(root);
  try {
    let ws = projects.openDemoProject();
    const shotId = ws.shots[0]!.id, projectId = ws.project.id, episodeId = ws.shots[0]!.episodeId;
    ws = projects.addSyntheticTake({ projectId, shotId, kind: "video" });
    const video = ws.takes.find((take) => take.shotId === shotId && take.kind === "video")!;
    ws = projects.selectTake({ projectId, shotId, takeId: video.id, kind: "video" });
    const cue = { id: "bell", kind: "impact" as const, offsetSec: 0.4, volumeDb: -8 };
    projects.updateShot({ projectId, shotId, actionSfxCues: [cue] });
    ws = projects.openProject(projectId);
    expect(pendingTimedVisualReviews(ws, episodeId)).toHaveLength(1);
    const shot = ws.shots.find((s) => s.id === shotId)!;
    projects.updateShot({ projectId, shotId, actionSfxCues: [{ ...cue, visualReview: makeTimedVisualReview(shot, video, cue) }] });
    ws = projects.openProject(projectId);
    expect(pendingTimedVisualReviews(ws, episodeId)).toHaveLength(0);
    expect(timedVisualIntegrityIssues(ws, ws.dirPath, episodeId)).toHaveLength(0);
    writeFileSync(path.join(ws.dirPath, video.mediaPath), "replaced in place");
    expect(timedVisualIntegrityIssues(ws, ws.dirPath, episodeId)).toHaveLength(1);
    expect((await preflightEpisodeExport({ workspace: ws, projectDir: ws.dirPath, episodeId })).blockingIssues.some((issue) => issue.includes("不一致"))).toBe(true);
    expect((await exportEpisodeToMp4({ workspace: ws, projectDir: ws.dirPath, episodeId, outputPath: path.join(root, "out.mp4") })).ok).toBe(false);
    await expect(exportStandardFinishingPack({ workspace: ws, projectDir: ws.dirPath, episodeId, targetDir: path.join(root, "pack") })).rejects.toThrow(/不一致/);
    expect(() => exportJianyingDraftBundle({ workspace: ws, episodeId, outputDir: path.join(root, "draft") })).toThrow(/不一致/);
    ws = projects.addSyntheticTake({ projectId, shotId, kind: "video" });
    const replacement = ws.takes.filter((take) => take.shotId === shotId && take.kind === "video").find((take) => take.id !== video.id)!;
    ws = projects.selectTake({ projectId, shotId, takeId: replacement.id, kind: "video" });
    expect(pendingTimedVisualReviews(ws, episodeId)).toHaveLength(1);
  } finally { projects.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
