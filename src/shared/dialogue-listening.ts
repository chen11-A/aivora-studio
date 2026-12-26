import type { ProjectWorkspace, Shot } from "./types/domain";

export type EpisodeReviewInput = {
  projectId: string;
  episodeId: string;
  expectedSnapshotDigest: string;
  heardShotIds: string[];
  heardTurnKeys?: string[];
};

export function needsDialogueListening(shot: Shot): boolean {
  return Boolean(shot.dialogue.trim() || shot.dialogueTurns?.some(turn => turn.text.trim()));
}

export function listeningShots(workspace: ProjectWorkspace, episodeId: string): Shot[] {
  return workspace.shots.filter(shot => shot.episodeId === episodeId && needsDialogueListening(shot))
    .sort((a, b) => a.orderIndex - b.orderIndex);
}

/** A single-line or legacy shot still uses its original shot-level confirmation. */
export function listeningLines(shot: Shot) {
  const turns = (shot.dialogueTurns ?? []).filter(turn => turn.text.trim());
  const lines = turns.length ? turns : [ { id: shot.id, speaker: shot.speaker, text: shot.dialogue } ];
  return lines.map((line, index) => ({
    key: JSON.stringify([shot.id, index, line.id]),
    label: [line.speaker, line.text].filter(Boolean).join(" "),
    multi: lines.length > 1,
  }));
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
  const expected = shots.flatMap(listeningLines).filter(line => line.multi);
  const heard = input.heardTurnKeys ?? [];
  if (!Array.isArray(heard) || heard.length !== expected.length || expected.some((line, i) => heard[i] !== line.key)) {
    return "请逐句试听并确认所有说话人、对白和句尾。";
  }
  return null;
}
