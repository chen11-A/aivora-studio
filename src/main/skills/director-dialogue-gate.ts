import { createHash } from "node:crypto";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { DirectorProposal } from "../../shared/types/jobs";
import type { ScriptReviewIssue } from "../../shared/types/story-pipeline";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { SqliteDriver } from "../storage/sqlite-driver";
import { reviewProposalAgainstScript } from "./script-reviewer";

export function dialogueAdaptationDigest(ws: ProjectWorkspace, shot: Shot): string {
  const script = ws.episodes.find((episode) => episode.id === shot.episodeId)?.scriptText ?? "";
  return createHash("sha256")
    .update(
      JSON.stringify({
        projectId: ws.project.id,
        episodeId: shot.episodeId,
        shotId: shot.id,
        script,
        dialogue: shot.dialogue,
        speaker: shot.speaker,
        speakerAssetId: shot.speakerAssetId,
        speakerStatus: shot.speakerStatus,
        sourceSpan: shot.sourceSpan,
        dialogueTurns: shot.dialogueTurns,
      }),
    )
    .digest("hex");
}

export function saveDialogueAdaptationApproval(
  db: SqliteDriver,
  ws: ProjectWorkspace,
  shot: Shot,
  proposalId: string,
  now: string,
): void {
  db.run(
    `INSERT INTO dialogue_adaptation_approvals (shot_id, proposal_id, input_digest, approved_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(shot_id) DO UPDATE SET proposal_id = excluded.proposal_id, input_digest = excluded.input_digest, approved_at = excluded.approved_at`,
    shot.id,
    proposalId,
    dialogueAdaptationDigest(ws, shot),
    now,
  );
}

export function incompleteEndingMessage(
  proposal: DirectorProposal,
  allowIncomplete: boolean | undefined,
): string | null {
  if (
    allowIncomplete ||
    !(
      proposal.grounding?.endingCovered === false ||
      proposal.reviewReport?.issues.some((issue) => issue.category === "ending_uncovered")
    )
  ) {
    return null;
  }
  const snippet = proposal.grounding?.endingSnippet
    ? `「${proposal.grounding.endingSnippet}」`
    : "收尾段落";
  return `导演审片阻断：当前拆镜未覆盖剧本结尾（${snippet}），已拦截直接采纳；请重新拆镜，或在提案审片栏显式勾选强制采纳后手工补拍收尾镜。`;
}

export function directorDialogueConflicts(
  proposal: DirectorProposal,
  ws: ProjectWorkspace,
  episodeId: string,
): ScriptReviewIssue[] {
  const episode = ws.episodes.find((ep) => ep.id === episodeId);
  const review = reviewProposalAgainstScript({
    proposal,
    scriptText: episode?.scriptText ?? "",
    contentMode: episode?.contentMode,
    existingAssets: ws.assets,
  });
  return review.issues.filter(
    (issue) =>
      issue.severity === "error" &&
      (issue.category === "ungrounded_dialogue" ||
        (issue.category === "wrong_speaker" && !issue.message.startsWith("角色标签"))),
  );
}

export function isWrongSpeakerConflict(issue: ScriptReviewIssue): boolean {
  return issue.category === "wrong_speaker" || issue.message.startsWith("原文说话人");
}

export function saveDirectorDialogueApprovals(
  db: SqliteDriver,
  projectId: string,
  episodeId: string,
  dirPath: string,
  issues: ScriptReviewIssue[],
  proposalId: string,
  now: string,
): void {
  const ws = readWorkspaceFromDb(db, projectId, dirPath);
  const shots = ws.shots
    .filter((shot) => shot.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  for (const index of new Set(
    issues.map((issue) => issue.shotIndex).filter((idx): idx is number => idx !== null),
  )) {
    if (shots[index]) saveDialogueAdaptationApproval(db, ws, shots[index]!, proposalId, now);
  }
}
