interface SnapshotIdentity { project: { id: string }; revision: number }
interface RenderIdentity { projectId: string; revision: number }

// Project identity is necessary even if two unrelated projects have equal
// revision numbers. This guard is shared by frame and whole-timeline results.
export function acceptsRender(snapshot: SnapshotIdentity | undefined, result: RenderIdentity): boolean {
  return snapshot?.project.id === result.projectId && snapshot.revision === result.revision;
}

export function acceptsFrame(snapshot: SnapshotIdentity | undefined, result: RenderIdentity,
  issuedTicket: number, currentTicket: number): boolean {
  return issuedTicket === currentTicket && acceptsRender(snapshot, result);
}
