import { createHash } from "node:crypto";
import type { DirectorProposedShotExtra } from "../../shared/director-v33-types";

import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { DirectorProposedShot } from "../../shared/types/jobs";

import type { SqliteDriver } from "../storage/sqlite-driver";

export const normalizeDialogueText = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "");

export type CrossShotDialogueFinding = {
  shotIndex: number;
  sceneIndex: number;
  paragraphIndex: number | null;
  severity: "error" | "warn";
  category: "wrong_speaker" | "ungrounded_dialogue";
  message: string;
  suggestion: string;
  isCrossShotSplit?: boolean;
  isRepeatedDialogue?: boolean;
};

export type RepeatedDialogueInfo = {
  shotIndex: number;
  paragraphIndex: number | null;
  dialogue: string;
  source?: { start: number; end: number; scriptSha256: string; speaker: string };
  scriptOccurrenceCount: number;
  proposalOccurrenceCount: number;
};

export function dialogueAdaptationDigest(ws: ProjectWorkspace, shot: Shot): string {
  const episode = ws.episodes.find((item) => item.id === shot.episodeId);
  const script = episode?.scriptText ?? "";
  return createHash("sha256")
    .update(
      JSON.stringify({
        projectId: ws.project.id,
        episodeId: shot.episodeId,
        shotId: shot.id,
        script,
        sourceAnchors: episode?.sourceAnchors?.length ? episode.sourceAnchors : undefined,
        original: episode?.adaptationSourceText ?? undefined,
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

export function dialogueAdaptationDigestForProposedShot(
  ws: ProjectWorkspace,
  episodeId: string,
  shotId: string,
  proposed: DirectorProposedShot,
  resolvedSpeakerAssetId: string | null,
  resolvedSpeakerStatus: Shot["speakerStatus"],
): string {
  const episode = ws.episodes.find((item) => item.id === episodeId);
  const script = episode?.scriptText ?? "";
  const extra = proposed as DirectorProposedShotExtra;
  return createHash("sha256")
    .update(
      JSON.stringify({
        projectId: ws.project.id,
        episodeId,
        shotId,
        script,
        sourceAnchors: episode?.sourceAnchors?.length ? episode.sourceAnchors : undefined,
        original: episode?.adaptationSourceText ?? undefined,
        dialogue: proposed.dialogue,
        speaker: proposed.speaker.trim(),
        speakerAssetId: resolvedSpeakerAssetId,
        speakerStatus: resolvedSpeakerStatus,
        sourceSpan: proposed.sourceSpan ?? null,
        dialogueTurns: extra.dialogueTurns?.length ? extra.dialogueTurns : undefined,
      }),
    )
    .digest("hex");
}

export function computeSplitDialogueGroupDigest(
  scriptText: string,
  paragraphIndex: number,
  groupShots: ReadonlyArray<{
    id?: string; dialogue: string; speaker: string; speakerAssetId?: string | null;
    speakerStatus?: Shot["speakerStatus"]; dialogueTurns?: unknown;
  }>,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        scriptText,
        paragraphIndex,
        shots: groupShots.map((s) => ({
          dialogue: s.dialogue,
          speaker: s.speaker.trim(),
          shotId: s.id ?? null,
          speakerAssetId: s.speakerAssetId ?? null,
          speakerStatus: s.speakerStatus ?? null,
          dialogueTurns: s.dialogueTurns ?? [],
        })),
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

export function saveSplitDialogueApprovalsForEpisode(
  db: SqliteDriver,
  ws: ProjectWorkspace,
  episodeId: string,
  approvedShotIds: ReadonlySet<string>,
  proposalId: string,
  now: string,
): void {
  const hasTable = Boolean(
    db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'director_split_dialogue_approvals'`,
    ),
  );
  if (!hasTable) return;
  const scriptText = ws.episodes.find((ep) => ep.id === episodeId)?.scriptText ?? "";
  const shots = ws.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const byPara = new Map<number, Shot[]>();
  for (const shot of shots) {
    if (
      shot.dialogue.trim() &&
      shot.sourceSpan &&
      shot.sourceSpan.paragraphStart === shot.sourceSpan.paragraphEnd
    ) {
      const list = byPara.get(shot.sourceSpan.paragraphStart) ?? [];
      list.push(shot);
      byPara.set(shot.sourceSpan.paragraphStart, list);
    }
  }
  const activeSplitShotIds = new Set<string>();
  for (const [paragraphIndex, group] of byPara.entries()) {
    if (group.length < 2) continue;
    const anyApproved = group.some((shot) => approvedShotIds.has(shot.id));
    if (!anyApproved) continue;
    const groupDigest = computeSplitDialogueGroupDigest(scriptText, paragraphIndex, group);
    for (const shot of group) {
      activeSplitShotIds.add(shot.id);
      db.run(
        `INSERT INTO director_split_dialogue_approvals
           (shot_id, episode_id, paragraph_index, group_digest, proposal_id, approved_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(shot_id) DO UPDATE SET
           episode_id = excluded.episode_id,
           paragraph_index = excluded.paragraph_index,
           group_digest = excluded.group_digest,
           proposal_id = excluded.proposal_id,
           approved_at = excluded.approved_at`,
        shot.id,
        episodeId,
        paragraphIndex,
        groupDigest,
        proposalId,
        now,
      );
    }
  }
  for (const shot of shots) {
    if (approvedShotIds.has(shot.id) && !activeSplitShotIds.has(shot.id)) {
      db.run(`DELETE FROM director_split_dialogue_approvals WHERE shot_id = ?`, shot.id);
    }
  }
}
