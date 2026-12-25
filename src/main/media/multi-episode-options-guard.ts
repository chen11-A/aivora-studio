import { readProjectExportOptionsInDb } from "../storage/project-export-options";
import type { ProjectStore } from "../storage/project-store";
import type { MultiEpisodeQueueItem } from "./multi-episode-exporter";

export type ExpectedBatchOptionsGuard = {
  projects: ProjectStore;
  projectId: string;
  expectedOptionsRevision?: number;
  expectedOptionsSha256?: string;
};

export function hasOutputOptionsChanged(
  projects: ProjectStore,
  projectId: string,
  expectedRevision?: number,
  expectedSha256?: string,
): boolean {
  if (expectedRevision === undefined && expectedSha256 === undefined) return false;
  const current = projects.withProjectDb(projectId, (db) =>
    readProjectExportOptionsInDb(db, projectId),
  );
  if (expectedRevision !== undefined && current.revision !== expectedRevision) return true;
  if (expectedSha256 !== undefined && current.contentSha256 !== expectedSha256) return true;
  return false;
}

export function stopChangedOutputQueue(
  input: ExpectedBatchOptionsGuard,
  remaining: MultiEpisodeQueueItem[],
  failed: string[],
): boolean {
  if (
    !hasOutputOptionsChanged(
      input.projects,
      input.projectId,
      input.expectedOptionsRevision,
      input.expectedOptionsSha256,
    )
  ) {
    return false;
  }
  for (const item of remaining) {
    item.status = "failed";
    item.errorMessage = "项目输出方案已变更，已停止后续分集导出，请核对后重新续跑。";
    if (!failed.includes(item.episodeId)) failed.push(item.episodeId);
  }
  return true;
}

export function markChangedOutputItem(
  input: ExpectedBatchOptionsGuard,
  item: MultiEpisodeQueueItem,
  failed: string[],
): void {
  if (
    !hasOutputOptionsChanged(
      input.projects,
      input.projectId,
      input.expectedOptionsRevision,
      input.expectedOptionsSha256,
    )
  ) {
    return;
  }
  item.status = "failed";
  item.errorMessage = "导出时项目输出方案已变更；旧方案成片已保留，请核对后续跑。";
  if (!failed.includes(item.episodeId)) failed.push(item.episodeId);
}
