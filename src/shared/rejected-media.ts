import type { ProjectWorkspace } from "./types/domain";

/** Match content hashes, not just paths or candidate IDs, across the whole project. */
export function rejectedMediaHashSet(workspace: ProjectWorkspace): Set<string> {
  const hashes = new Set(workspace.takes.filter((take) => take.rejected && take.mediaSha256).map((take) => take.mediaSha256!));
  for (const shot of workspace.shots) for (const candidate of shot.seamState?.seamContinuations ?? shot.performanceSheet?.seamContinuations ?? []) {
    if (candidate.status === "discarded" && candidate.mediaSha256) hashes.add(candidate.mediaSha256);
  }
  return hashes;
}

export function hasRejectedMedia(workspace: ProjectWorkspace, hashes: Array<string | null | undefined>): boolean {
  const rejected = rejectedMediaHashSet(workspace);
  return hashes.some((hash) => Boolean(hash && rejected.has(hash)));
}
