import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { episodeReviewIssue } from "../../shared/delivery-selection";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import type { ProjectStore } from "../storage/project-store";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { exportVisualReviewProblem } from "./export-visual-review-gate";
import type { FinishingPackInput, FinishingPackResult } from "./finishing-pack";

// Encode privately. The destination and its relinkable XML must become visible
// together, only after the last asynchronous media operation has completed.
export async function publishFinishingPack(input: FinishingPackInput, projects: ProjectStore,
  render: (stage: string) => Promise<FinishingPackResult>) {
  const { workspace, episodeId } = input;
  const digest = computeEpisodeExportSnapshotDigest(workspace, episodeId);
  const packDir = path.resolve(input.targetDir);
  function recheck() {
    const current = projects.openProject(workspace.project.id);
    const issue = episodeReviewIssue(current, episodeId,
      take => hashConfinedFile(current.dirPath, take.mediaPath) === take.mediaSha256?.toLowerCase());
    if (issue) throw new Error(issue);
    if (current.dirPath !== workspace.dirPath || computeEpisodeExportSnapshotDigest(current, episodeId) !== digest)
      throw new Error("导出期间精剪版本已变化，未发布素材包。");
    const review = projects.withProjectDb(current.project.id, db =>
      exportVisualReviewProblem(current, current.dirPath, episodeId, { db, requireExplicitTimedReviews: false }));
    if (review) throw new Error(review);
    if (existsSync(packDir)) throw new Error("精剪目录已存在，请重新导出到新目录。");
  }
  recheck();
  mkdirSync(path.dirname(packDir), { recursive: true });
  const stage = mkdtempSync(path.join(path.dirname(packDir), ".finishing-"));
  let published = false;
  try {
    const result = await render(stage);
    if (!result.ok) throw new Error(result.message);
    recheck();
    renameSync(stage, packDir);
    published = true;
    const file = (name: string) => path.join(packDir, path.relative(stage, name));
    const { dialogue, ambience, sfx, bgm } = result.stemFiles;
    return {
      ...result, packDir, message: result.message.replace(stage, () => packDir),
      stemFiles: { dialogue: file(dialogue), ambience: file(ambience), sfx: file(sfx), bgm: file(bgm) },
      srtPath: file(result.srtPath), assPath: file(result.assPath), edlPath: file(result.edlPath),
      fcpxmlPath: file(result.fcpxmlPath), otioPath: file(result.otioPath), timelineJsonPath: file(result.timelineJsonPath),
      timebaseDocPath: file(result.timebaseDocPath), checksumsPath: file(result.checksumsPath), licensesPath: file(result.licensesPath),
    };
  } finally {
    if (!published) rmSync(stage, { recursive: true, force: true });
  }
}
