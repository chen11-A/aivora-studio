import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { deliveryIntegrityProblem } from "./delivery-integrity";
import { hasOutputOptionsChanged, type ExpectedBatchOptionsGuard } from "./multi-episode-options-guard";
import { isVerifiedCompletedItem, type MultiEpisodeQueueState } from "./multi-episode-queue";

// A successful render or a valid merged file does not prove its source episodes are still current.
export function recheckBatch(guard: ExpectedBatchOptionsGuard, queue: MultiEpisodeQueueState,
  failed: string[], custom: boolean): void {
  const { projects, projectId, expectedOptionsRevision, expectedOptionsSha256 } = guard;
  const ws = projects.openProject(projectId);
  const changed = hasOutputOptionsChanged(projects, projectId, expectedOptionsRevision, expectedOptionsSha256);
  for (const item of queue.items) {
    if (item.status !== "completed") continue;
    const formal = item.exportMode === "formal";
    const digest = computeEpisodeExportSnapshotDigest(ws, item.episodeId);
    const issue = changed ? "项目输出方案已变更" :
      !isVerifiedCompletedItem(item, digest, item.exportMode ?? "preview", queue.optionsContentSha256!,
        queue.optionsRevision, projects, projectId, custom) ? "分集版本、输出文件或质检记录已变化" :
      custom ? null : deliveryIntegrityProblem(projects, ws, item.episodeId, formal, formal);
    if (!issue) continue;
    item.status = "failed";
    item.errorMessage = issue + "，请核对后续跑。";
    if (!failed.includes(item.episodeId)) failed.push(item.episodeId);
  }
  if (failed.length) {
    queue.mergedOutputPath = null;
    queue.mergedOutputSha256 = null;
    queue.mergedFrameJumpCheck = null;
  }
}
