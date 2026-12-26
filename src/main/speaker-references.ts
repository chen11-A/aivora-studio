import type { DirectorProposedShotExtra } from "../shared/director-v33-types";
import type { Asset, UpdateShotInput } from "../shared/types/domain";
import type { DirectorProposal } from "../shared/types/jobs";
import type { SqliteDriver } from "./storage/sqlite-driver";

/** Validate only explicit speaker changes. Legacy bindings must not block unrelated edits. */
export function assertShotSpeakerReferences(db: SqliteDriver, input: UpdateShotInput): void {
  const ids = new Set([input.speakerAssetId, ...(input.dialogueTurns ?? []).map((turn) => turn.speakerAssetId)]);
  for (const id of ids) {
    if (!id) continue;
    if (!db.get("SELECT 1 FROM assets WHERE project_id = ? AND id = ? AND kind = 'character'", input.projectId, id)) {
      throw new Error("说话人必须绑定当前作品中存在的角色，请重新选择或清空绑定。");
    }
  }
}

/** The proposal inspector and the final transaction must reject the same invalid bindings. */
export function* invalidDirectorSpeakerNames(proposal: DirectorProposal, assets: Asset[]): Generator<string> {
  const actors = new Map(assets
    .filter((a) => a.kind === "character" && (!proposal.targetProjectId || a.projectId === proposal.targetProjectId))
    .map((a) => [a.id, a.name.trim()]));
  for (const scene of proposal.scenes) {
    for (const shot of scene.shots) {
      if (shot.speakerAssetId && actors.get(shot.speakerAssetId) !== shot.speaker.trim()) {
        yield shot.speaker.trim();
      }
      for (const turn of (shot as DirectorProposedShotExtra).dialogueTurns ?? []) {
        if (!turn.speakerAssetId) continue;
        const name = turn.speaker.trim();
        const boundName = actors.get(turn.speakerAssetId);
        // A turn may identify its actor solely by ID, as in prepareSpeechTurns.
        if (boundName === undefined || (name && name !== boundName)) yield name;
      }
    }
  }
}
