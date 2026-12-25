import { createHash } from "node:crypto";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { SqliteDriver } from "./sqlite-driver";

/** Approval is invalidated by any change to the source, speaker, dialogue, or turn binding. */
export function dialogueAdaptationDigest(ws: ProjectWorkspace, shot: Shot): string {
  const script = ws.episodes.find((episode) => episode.id === shot.episodeId)?.scriptText ?? "";
  return createHash("sha256").update(JSON.stringify({ projectId: ws.project.id, episodeId: shot.episodeId,
    shotId: shot.id, script, dialogue: shot.dialogue, speaker: shot.speaker, speakerAssetId: shot.speakerAssetId,
    speakerStatus: shot.speakerStatus, sourceSpan: shot.sourceSpan, dialogueTurns: shot.dialogueTurns })).digest("hex");
}

export function hasDialogueAdaptationApproval(ws: ProjectWorkspace, shot: Shot): boolean {
  return Boolean(ws.dialogueAdaptationApprovals?.[shot.id] && ws.dialogueAdaptationApprovals[shot.id] === dialogueAdaptationDigest(ws, shot));
}

export function saveDialogueAdaptationApproval(db: SqliteDriver, ws: ProjectWorkspace, shot: Shot, proposalId: string, now: string): void {
  db.run(`INSERT INTO dialogue_adaptation_approvals (shot_id, proposal_id, input_digest, approved_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(shot_id) DO UPDATE SET proposal_id = excluded.proposal_id, input_digest = excluded.input_digest, approved_at = excluded.approved_at`,
  shot.id, proposalId, dialogueAdaptationDigest(ws, shot), now);
}
