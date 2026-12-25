import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { timedVisualEventKey } from "../../shared/timed-visual-review";
import { ProjectStore } from "../storage/project-store";
import { exportEpisodeToMp4 } from "./export-pipeline";
import {
  confirmTimedVisualReviewInDb,
  exportVisualReviewProblem,
} from "./export-visual-review-gate";
import { timedVisualIntegrityIssues } from "./timed-visual-integrity";

describe("timed-visual-integrity and export-visual-review-gate", () => {
  it("persists timed reviews in SQLite, detects replaced video bytes on disk, and blocks stale versions in export", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-timed-review-"));
    const projects = new ProjectStore(root);
    try {
      let ws = projects.openDemoProject();
      const projectId = ws.project.id;
      const shotId = ws.shots[0]!.id;
      const episodeId = ws.shots[0]!.episodeId;

      ws = projects.addSyntheticTake({ projectId, shotId, kind: "video" });
      const video = ws.takes.find((take) => take.shotId === shotId && take.kind === "video")!;
      ws = projects.selectTake({ projectId, shotId, takeId: video.id, kind: "video" });

      const cue = { id: "bell", kind: "impact" as const, offsetSec: 0.4, volumeDb: -8 };
      projects.updateShot({ projectId, shotId, actionSfxCues: [cue] });
      ws = projects.openProject(projectId);

      // Strict check flags unreviewed cue
      expect(
        projects.withProjectDb(projectId, (db) =>
          exportVisualReviewProblem(ws, ws.dirPath, episodeId, {
            db,
            requireExplicitTimedReviews: true,
          }),
        ),
      ).toContain("待核对");

      // Confirm timed review in SQLite -> passes both strict gate and integrity check
      const eventKey = timedVisualEventKey(shotId, cue);
      const confirmed = projects.withProjectDb(projectId, (db) =>
        confirmTimedVisualReviewInDb(db, ws, shotId, eventKey),
      );
      expect(confirmed.ok).toBe(true);
      expect(
        projects.withProjectDb(projectId, (db) =>
          exportVisualReviewProblem(ws, ws.dirPath, episodeId, {
            db,
            requireExplicitTimedReviews: true,
          }),
        ),
      ).toBeNull();
      expect(timedVisualIntegrityIssues(ws, ws.dirPath, episodeId)).toHaveLength(0);

      // Tampering with video bytes on disk blocks export immediately!
      writeFileSync(path.join(ws.dirPath, video.mediaPath), "replaced in place");
      expect(timedVisualIntegrityIssues(ws, ws.dirPath, episodeId)).toHaveLength(1);
      const blockedTamper = await exportEpisodeToMp4({
        workspace: ws,
        projectDir: ws.dirPath,
        episodeId,
        outputPath: path.join(root, "out-tamper.mp4"),
        projects,
      });
      expect(blockedTamper.ok).toBe(false);
      expect(blockedTamper.message).toContain("不一致");

      // Switching to a new replacement take makes previously recorded review STALE -> blocks export!
      ws = projects.addSyntheticTake({ projectId, shotId, kind: "video" });
      const replacement = ws.takes
        .filter((take) => take.shotId === shotId && take.kind === "video")
        .find((take) => take.id !== video.id)!;
      ws = projects.selectTake({ projectId, shotId, takeId: replacement.id, kind: "video" });
      const blockedStale = await exportEpisodeToMp4({
        workspace: ws,
        projectDir: ws.dirPath,
        episodeId,
        outputPath: path.join(root, "out-stale.mp4"),
        projects,
      });
      expect(blockedStale.ok).toBe(false);
      expect(blockedStale.message).toContain("待核对");
    } finally {
      projects.closeAll();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
