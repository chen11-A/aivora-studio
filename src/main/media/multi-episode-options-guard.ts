import type { ProjectStore } from "../storage/project-store";
import { readProjectExportOptions } from "../storage/project-export-options";
import type { MultiEpisodeQueueItem } from "./multi-episode-exporter";

export function hasOutputOptionsChanged(projects: ProjectStore, projectId: string, expected?: number): boolean {
  return expected !== undefined && readProjectExportOptions(projects, projectId).revision !== expected;
}

export function stopChangedOutputQueue(input: { projects: ProjectStore; projectId: string; expectedOptionsRevision?: number }, remaining: MultiEpisodeQueueItem[], failed: string[]): boolean {
  if (!hasOutputOptionsChanged(input.projects, input.projectId, input.expectedOptionsRevision)) return false;
  for (const item of remaining) {
    item.status = "failed";
    item.errorMessage = "项目输出方案已变更，请核对后重新续跑。";
    failed.push(item.episodeId);
  }
  return true;
}

export function markChangedOutputItem(input: { projects: ProjectStore; projectId: string; expectedOptionsRevision?: number }, item: MultiEpisodeQueueItem, failed: string[]): void {
  if (!hasOutputOptionsChanged(input.projects, input.projectId, input.expectedOptionsRevision)) return;
  item.status = "failed";
  item.errorMessage = "导出时项目输出方案已变更；旧方案成片已保留，请核对后续跑。";
  if (!failed.includes(item.episodeId)) failed.push(item.episodeId);
}
