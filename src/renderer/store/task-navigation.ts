import { create } from "zustand";
import type { Job, ProjectWorkspace } from "@shared/types/domain";
import { useStudioStore, flushPendingSaves } from "./useStudioStore";
import { useDeliveryStore } from "./useDeliveryStore";
import { useAiGenerationStore } from "./useAiGenerationStore";
import { cancelPlayheadRestore } from "./resume-playhead";
import { isCurrentStudioSession, onStudioSessionReset, studioSessionToken } from "./studio-session";
import { addressProblem, issueAddress, jobTargets, type TaskAddress } from "./task-target";

export { issueTargetLabel } from "./task-target";
type Navigation = {
  pending: TaskAddress | null;
  back: { address: TaskAddress; fromJobs: boolean } | null;
};
export const useTaskNavigation = create<Navigation>(() => ({ pending: null, back: null }));
let sequence = 0;
let editor: TaskAddress | null = null;
let cast: TaskAddress | null = null;

onStudioSessionReset(() => {
  ++sequence;
  editor = cast = null;
  useTaskNavigation.setState({ pending: null, back: null });
});

// Drop delayed focus when the author has already moved elsewhere during timeline loading.
useStudioStore.subscribe(state => {
  const pending = useTaskNavigation.getState().pending;
  if (pending && (state.activeStage !== pending.stage || state.workspace?.project.id !== pending.projectId ||
      (pending.episodeId && state.activeEpisodeId !== pending.episodeId) ||
      (pending.shotId && pending.shotId !== state.activeShotId))) takeTaskFocus(pending);
});

export function rememberPosition(position: TaskAddress) {
  if (position.stage === "editor") editor = position;
  if (position.stage === "cast") cast = position;
}

export function takeTaskFocus(position: TaskAddress) {
  if (useTaskNavigation.getState().pending === position) useTaskNavigation.setState({ pending: null });
}

function currentPosition(ws: ProjectWorkspace): TaskAddress {
  const { activeEpisodeId, activeStage, activeShotId } = useStudioStore.getState();
  const base = { projectId: ws.project.id, stage: activeStage, episodeId: activeEpisodeId, shotId: activeShotId };
  if (activeStage === "editor" && editor && editor.episodeId === activeEpisodeId && editor.shotId === activeShotId)
    return editor;
  if (activeStage === "cast" && cast?.assetId) return { ...base, assetId: cast.assetId };
  if (activeStage === "delivery") {
    const session = useDeliveryStore.getState().byProject[ws.project.id];
    if (session?.previewEpisodeId) return { ...base, episodeId: session.previewEpisodeId, shotId: null, offsetSec: session.previewTimeSec };
  }
  return base;
}

async function navigate(dest: TaskAddress, mode: "job" | "issue" | "guide" | "back", job?: Job): Promise<boolean> {
  const start = useStudioStore.getState();
  const token = studioSessionToken();
  if (!start.workspace || !isCurrentStudioSession(token, dest.projectId)) {
    start.showToast("任务所属作品已切换，无法定位。");
    return false;
  }
  const origin = currentPosition(start.workspace);
  const request = ++sequence;
  const hadDrawer = useAiGenerationStore.getState().jobDrawerOpen;
  const ok = await flushPendingSaves();
  const current = useStudioStore.getState();
  const ws = current.workspace;
  if (request !== sequence || !isCurrentStudioSession(token, dest.projectId) || !ws ||
      start.activeStage !== current.activeStage || start.activeEpisodeId !== current.activeEpisodeId ||
      start.activeShotId !== current.activeShotId || (hadDrawer && !useAiGenerationStore.getState().jobDrawerOpen)) return false;
  const stop = (reason: string) => { current.showToast(reason); return false; };
  if (!ok) return stop("保存失败，已保留当前页面。请重试保存后再定位。");
  const problem = addressProblem(ws, dest);
  if (problem) return stop(problem);
  if (job) {
    const live = useAiGenerationStore.getState().jobs.find(item => item.id === job.id && item.projectId === dest.projectId);
    if (!live || live.inputSha256 !== job.inputSha256 ||
        !jobTargets(ws, live).routes.some(item => JSON.stringify(item.address) === JSON.stringify(dest)))
      return stop("任务来源、镜头或对白已变化，请刷新任务后重新定位。");
  }
  cancelPlayheadRestore();
  const ep = dest.episodeId ?? current.activeEpisodeId;
  const keep = ep === current.activeEpisodeId ? current.activeShotId : null;
  const shotId = dest.shotId ?? keep;
  if (dest.stage === "delivery") {
    const delivery = useDeliveryStore.getState();
    delivery.syncEpisodes(ws.project.id, ws.episodes.map(item => item.id));
    delivery.patchSession(ws.project.id, { previewEpisodeId: ep, previewTimeSec: dest.offsetSec ?? 0 });
  }
  // One transition after the same-session save barrier. Never show the first shot of an intermediate episode.
  useStudioStore.setState({ activeStage: dest.stage, activeEpisodeId: ep, activeShotId: shotId, navigationTarget: null });
  useTaskNavigation.setState({
    pending: dest.stage === "editor" || dest.assetId ? dest : null,
    back: mode === "back" ? null : { address: origin, fromJobs: hadDrawer },
  });
  if (hadDrawer) useAiGenerationStore.getState().setJobDrawerOpen(false);
  return true;
}

export function navigateJob(job: Job, dest: TaskAddress) {
  return navigate(dest, "job", job);
}

export function navigateIssue(projectId: string, episodeId: string, shotId: string): Promise<boolean> {
  return navigate(issueAddress(projectId, episodeId, shotId), "issue");
}

export function navigateGuide(dest: TaskAddress) {
  return navigate(dest, "guide");
}

export async function returnToOrigin() {
  const entry = useTaskNavigation.getState().back;
  if (!entry) return;
  const token = studioSessionToken();
  if (await navigate(entry.address, "back") && isCurrentStudioSession(token, entry.address.projectId) &&
      entry.fromJobs) useAiGenerationStore.getState().setJobDrawerOpen(true);
}
