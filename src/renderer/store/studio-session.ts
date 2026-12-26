import type { ProjectWorkspace } from "../../shared/types/domain";
import { useStudioStore } from "./useStudioStore";

let epoch = 0;
let requestSeq = 0;
export const studioSessionToken = () => epoch;
export const advanceStudioSession = () => { epoch += 1; };
export const beginStudioOpen = () => ++requestSeq;
export const isLatestStudioOpen = (request: number) => request === requestSeq;
export function isCurrentStudioSession(token: number, projectId: string): boolean {
  return token === epoch && useStudioStore.getState().workspace?.project.id === projectId;
}

export function cleanIpcError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : fallback;
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, "").trim() || fallback;
}

/** Capture before awaiting IPC so an old result cannot target a reopened copy. */
export function captureWorkspaceReply() {
  const token = studioSessionToken();
  const id = useStudioStore.getState().workspace?.project.id;
  const active = () => !!id && isCurrentStudioSession(token, id);
  function apply(workspace: ProjectWorkspace) {
    if (!active() || workspace.project.id !== id) return false;
    useStudioStore.getState().applyIncomingWorkspace(workspace);
    return true;
  }
  function update(edit: (current: ProjectWorkspace) => ProjectWorkspace) {
    const current = useStudioStore.getState().workspace;
    return !!current && active() && apply(edit(current));
  }
  return { active, apply, update };
}
