type Playhead = { projectId: string; episodeId: string; shotId: string; offset: number; inspectorShotId?: string };
let pending: Playhead | null = null;
const key = (projectId: string, episodeId: string) => `aivora.playhead.v1.${projectId}.${episodeId}`;

export function preparePlayheadRestore(projectId: string, episodeId: string | null, shotId: string | null, editor: boolean): void {
  pending = null;
  if (!editor || !episodeId || !shotId) return;
  try {
    const value = JSON.parse(localStorage.getItem(key(projectId, episodeId)) ?? "null") as Playhead | null;
    if (value?.projectId === projectId && value.episodeId === episodeId &&
        typeof value.shotId === "string" && (value.inspectorShotId ?? value.shotId) === shotId &&
        Number.isFinite(value.offset) && value.offset >= 0) pending = value;
  } catch { /* invalid state is ignored */ }
}
export function cancelPlayheadRestore(): void { pending = null; }
export function pendingPlayheadRestore(projectId: string, episodeId: string, shotId: string | null): Playhead | null {
  return pending?.projectId === projectId && pending.episodeId === episodeId &&
    (pending.inspectorShotId ?? pending.shotId) === shotId ? pending : null;
}
export function savePlayhead(projectId: string, episodeId: string, shotId: string, offset: number, inspectorShotId?: string): void {
  if (!Number.isFinite(offset) || offset < 0 || pending) return;
  try { localStorage.setItem(key(projectId, episodeId), JSON.stringify({ projectId, episodeId, shotId, offset, inspectorShotId })); } catch { /* storage can be unavailable */ }
}
