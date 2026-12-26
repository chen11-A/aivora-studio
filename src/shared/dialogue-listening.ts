import type { ProjectWorkspace, Shot } from "./types/domain";

export type EpisodeReviewInput = {
  projectId: string;
  episodeId: string;
  expectedSnapshotDigest: string;
  heardShotIds: string[];
};

export function needsDialogueListening(shot: Shot): boolean {
  return Boolean(shot.dialogue.trim() || shot.dialogueTurns?.some(turn => turn.text.trim()));
}

export function listeningShots(workspace: ProjectWorkspace, episodeId: string): Shot[] {
  return workspace.shots.filter(shot => shot.episodeId === episodeId && needsDialogueListening(shot))
    .sort((a, b) => a.orderIndex - b.orderIndex);
}

export function listeningIssue(workspace: ProjectWorkspace, input: EpisodeReviewInput, digest: string): string | null {
  if (!workspace.episodes.some(ep => ep.id === input.episodeId) || workspace.project.id !== input.projectId ||
      input.expectedSnapshotDigest !== digest) {
    return "分集或审片版本已变化，请刷新并重新核对当前版本。";
  }
  const shots = listeningShots(workspace, input.episodeId);
  if (!Array.isArray(input.heardShotIds) || input.heardShotIds.length !== shots.length ||
      shots.some((shot, i) => input.heardShotIds[i] !== shot.id)) {
    return "请逐镜试听当前版本，确认能听清说话人和完整台词。仅有环境声时请先修复对白。";
  }
  return null;
}
