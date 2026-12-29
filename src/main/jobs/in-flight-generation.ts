// One Electron main process owns both the queued media requests and direct text/music
// calls. A reservation alone isn't proof of a live request: it survives a restart.
const inFlight = new Map<string, { projectId: string; jobId?: string }>();

export function trackPaidGeneration(projectId: string, ledgerId: string, jobId?: string): () => void {
  inFlight.set(ledgerId, { projectId, jobId });
  return () => { inFlight.delete(ledgerId); };
}

export function isActiveReservation(projectId: string, ledgerId: string): boolean {
  return inFlight.get(ledgerId)?.projectId === projectId;
}

export function activeGenerationCount(): number {
  return inFlight.size;
}

export function activeGenerationCountForProject(projectId: string): number {
  return [...inFlight.values()].filter((owner) => owner.projectId === projectId).length;
}

export function activeJobIdsForProject(projectId: string): ReadonlySet<string> {
  const jobs = new Set<string>();
  for (const owner of inFlight.values()) {
    if (owner.projectId === projectId && owner.jobId) jobs.add(owner.jobId);
  }
  return jobs;
}
